#!/usr/bin/env python3
"""Local GPU HTTP queue worker for Microsoft TRELLIS / TRELLIS.2.

Implements the exact HTTP contract consumed by EMAD's TanStack AI adapter
(`apps/emad-asset-pipeline/src/generate/adapters/trellis2-local.ts`):
  - GET  /health
  - POST /v1/jobs
  - GET  /v1/jobs/<jobId>
  - GET  /v1/jobs/<jobId>/result
  - GET  /v1/jobs/<jobId>/model.glb
  - POST /v1/jobs/<jobId>/cancel

All reference imagery stays strictly local on loopback/LAN and generated GLB files
are saved under EMAD_TRELLIS_JOBS_DIR (default: /mnt/d/emad-trellis/jobs).
"""
from __future__ import annotations

import base64
from contextlib import contextmanager, nullcontext
import ctypes
from dataclasses import dataclass, field
import gc
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import queue
import sys
import threading
import time
import traceback
from typing import Any
from urllib.parse import unquote, urlparse
import uuid

# Configure 16 GB VRAM-friendly PyTorch / TRELLIS environment BEFORE importing torch.
# Note: Do NOT enable expandable_segments:True on WSL2 (WDDM lacks cuMemCreate VMM support).
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "max_split_size_mb:256")
os.environ.setdefault("ATTN_BACKEND", "xformers")
os.environ.setdefault("SPCONV_ALGO", "implicit_gemm")

TRELLIS_REPO = os.environ.get("EMAD_TRELLIS_REPO", "/opt/TRELLIS")
if TRELLIS_REPO and Path(TRELLIS_REPO).is_dir() and TRELLIS_REPO not in sys.path:
    sys.path.insert(0, TRELLIS_REPO)

from PIL import Image  # noqa: E402
import torch  # noqa: E402


def _patch_flexicubes_low_mem(fc: Any) -> None:
    """Eliminate ~3.5 GB of wasted full-grid allocations inside FlexiCubes (bit-for-bit identical)."""
    if getattr(fc, "_emad_low_mem_patched", False):
        return

    def _normalize_weights_sparse(beta: Any, alpha: Any, gamma_f: Any, surf_cubes: torch.Tensor, weight_scale: float):
        n_surf = int(surf_cubes.sum().item())
        if beta is not None:
            beta_s = torch.tanh(beta[surf_cubes]) * weight_scale + 1.0
        else:
            beta_s = torch.ones((n_surf, 12), dtype=torch.float, device=fc.device)
        if alpha is not None:
            alpha_s = torch.tanh(alpha[surf_cubes]) * weight_scale + 1.0
        else:
            alpha_s = torch.ones((n_surf, 8), dtype=torch.float, device=fc.device)
        if gamma_f is not None:
            gamma_s = torch.sigmoid(gamma_f[surf_cubes]) * weight_scale + (1.0 - weight_scale) / 2.0
        else:
            gamma_s = torch.ones((n_surf,), dtype=torch.float, device=fc.device)
        return beta_s, alpha_s, gamma_s

    @torch.no_grad()
    def _get_case_id_sparse(occ_fx8: torch.Tensor, surf_cubes: torch.Tensor, res: Any):
        case_ids = (occ_fx8[surf_cubes] * fc.cube_corners_idx.to(fc.device).unsqueeze(0)).sum(-1)
        problem_config = fc.check_table.to(fc.device)[case_ids]
        to_check = problem_config[..., 0] == 1
        problem_config = problem_config[to_check]
        if problem_config.shape[0] == 0:
            return case_ids
        if not isinstance(res, (list, tuple)):
            res = [res, res, res]
        r0, r1, r2 = int(res[0]), int(res[1]), int(res[2])
        surf_flat = torch.nonzero(surf_cubes, as_tuple=False).squeeze(1)
        prob_flat = surf_flat[to_check]
        vx = prob_flat // (r1 * r2)
        vy = (prob_flat // r2) % r1
        vz = prob_flat % r2
        vol_idx_problem = torch.stack((vx, vy, vz), dim=-1)
        prob_flag = torch.zeros((r0, r1, r2), device=fc.device, dtype=torch.bool)
        prob_flag[vx, vy, vz] = True
        vol_idx_problem_adj = vol_idx_problem + problem_config[..., 1:4]
        within_range = (
            (vol_idx_problem_adj[..., 0] >= 0) & (vol_idx_problem_adj[..., 0] < r0)
            & (vol_idx_problem_adj[..., 1] >= 0) & (vol_idx_problem_adj[..., 1] < r1)
            & (vol_idx_problem_adj[..., 2] >= 0) & (vol_idx_problem_adj[..., 2] < r2)
        )
        vol_idx_problem_adj = vol_idx_problem_adj[within_range]
        problem_config = problem_config[within_range]
        to_invert = prob_flag[
            vol_idx_problem_adj[..., 0], vol_idx_problem_adj[..., 1], vol_idx_problem_adj[..., 2]
        ]
        idx = torch.arange(case_ids.shape[0], device=fc.device)[to_check][within_range][to_invert]
        case_ids.index_put_((idx,), problem_config[to_invert][..., -1])
        return case_ids

    fc._normalize_weights = _normalize_weights_sparse
    fc._get_case_id = _get_case_id_sparse
    fc._emad_low_mem_patched = True


def _patch_sparse_groupnorm_low_mem() -> None:
    """Replace SparseGroupNorm32.forward with chunked float32 accumulation.

    Stock TRELLIS casts the entire `[N, C]` sparse feature tensor to float32 and
    copies per-batch slices through `F.group_norm`, allocating ~4x copies (~3.9 GB
    on dense 256^3 upsample grids). Accumulating group mean/variance in chunks of
    65,536 voxels keeps peak temporary VRAM below 32 MB with identical math.
    """
    from trellis.modules.sparse.norm import SparseGroupNorm32

    if getattr(SparseGroupNorm32, "_emad_low_mem_patched", False):
        return

    chunk_rows = 65_536

    def _chunked_groupnorm32_forward(self: Any, x: Any) -> Any:
        orig_dtype = x.feats.dtype
        out = torch.empty_like(x.feats)
        w = self.weight.float() if (self.affine and self.weight is not None) else None
        b = self.bias.float() if (self.affine and self.bias is not None) else None
        num_groups = int(self.num_groups)
        channels = int(x.shape[1])
        cpg = channels // num_groups

        for k in range(x.shape[0]):
            sl = x.layout[k]
            feats = x.feats[sl]
            n = int(feats.shape[0])
            if n == 0:
                continue
            denom = float(n * cpg)
            sum_g = torch.zeros(num_groups, device=feats.device, dtype=torch.float32)
            for s in range(0, n, chunk_rows):
                e = min(s + chunk_rows, n)
                c = feats[s:e].float().view(-1, num_groups, cpg)
                sum_g += c.sum(dim=(0, 2))
            mean = sum_g / denom

            sq_diff_g = torch.zeros(num_groups, device=feats.device, dtype=torch.float32)
            for s in range(0, n, chunk_rows):
                e = min(s + chunk_rows, n)
                c = feats[s:e].float().view(-1, num_groups, cpg) - mean[None, :, None]
                sq_diff_g += (c * c).sum(dim=(0, 2))
            rstd = torch.rsqrt((sq_diff_g / denom).clamp_min(0.0) + float(self.eps))

            out_target = out[sl] if isinstance(sl, slice) else torch.empty_like(feats)
            for s in range(0, n, chunk_rows):
                e = min(s + chunk_rows, n)
                y = ((feats[s:e].float().view(-1, num_groups, cpg) - mean[None, :, None]) * rstd[None, :, None]).reshape(-1, channels)
                if w is not None:
                    y = y * w
                if b is not None:
                    y = y + b
                out_target[s:e] = y.to(orig_dtype)
            if not isinstance(sl, slice):
                out[sl] = out_target

        return x.replace(out)

    SparseGroupNorm32.forward = _chunked_groupnorm32_forward  # type: ignore[method-assign]
    SparseGroupNorm32._emad_low_mem_patched = True


def _patch_subdivide_block_low_mem() -> None:
    """Offload skip branch during SparseSubdivideBlock3d to reduce peak CUDA VRAM at 256^3."""
    from trellis.models.structured_latent_vae.decoder_mesh import SparseSubdivideBlock3d

    if getattr(SparseSubdivideBlock3d, "_emad_low_mem_patched", False):
        return

    def _low_mem_subdivide_forward(self: Any, x: Any) -> Any:
        dev = x.device
        h = self.act_layers(x)
        x_cpu = x.to(torch.device("cpu"))
        del x
        if dev.type == "cuda":
            torch.cuda.empty_cache()
        h = self.sub(h)
        for layer in self.out_layers:
            h = layer(h)
            if dev.type == "cuda":
                torch.cuda.empty_cache()
        x_cuda = x_cpu.to(dev)
        del x_cpu
        x_sub = self.sub(x_cuda)
        del x_cuda
        skip = self.skip_connection(x_sub)
        del x_sub
        h = h + skip
        del skip
        if dev.type == "cuda":
            torch.cuda.empty_cache()
        return h

    SparseSubdivideBlock3d.forward = _low_mem_subdivide_forward  # type: ignore[method-assign]
    SparseSubdivideBlock3d._emad_low_mem_patched = True


def _trim_host_ram() -> None:
    gc.collect()
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except Exception:
        pass

try:
    import xformers.ops.fmha as _xfmha  # noqa: E402

    if not hasattr(_xfmha, "BlockDiagonalMask") and hasattr(_xfmha, "attn_bias"):
        _xfmha.BlockDiagonalMask = _xfmha.attn_bias.BlockDiagonalMask  # type: ignore[attr-defined]
except Exception:
    pass


@dataclass
class JobRecord:
    job_id: str
    model_id: str
    seed: int
    texture_size: int
    simplify_ratio: float
    images_bytes: list[bytes]
    status: str = "pending"  # pending | processing | completed | failed | cancelled
    progress: int = 0
    error: str | None = None
    output_path: Path | None = None
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None
    cancelled: bool = False


class TrellisBackend:
    """Serialized single-GPU runner tuned for 16 GB VRAM (RTX 4070 Ti SUPER)."""

    def __init__(self, model_id: str, jobs_dir: Path) -> None:
        self.model_id = model_id
        self.jobs_dir = jobs_dir
        self.jobs_dir.mkdir(parents=True, exist_ok=True)
        self._pipeline: Any = None
        self._postprocess: Any = None
        self._load_lock = threading.Lock()
        self._jobs: dict[str, JobRecord] = {}
        self._jobs_lock = threading.Lock()
        self._queue: queue.Queue[str] = queue.Queue()
        self._worker = threading.Thread(target=self._run_loop, name="trellis-gpu-worker", daemon=True)
        self._worker.start()

    def _ensure_loaded(self) -> None:
        if self._pipeline is not None:
            return
        with self._load_lock:
            if self._pipeline is not None:
                return
            low_vram = os.environ.get("EMAD_TRELLIS_LOW_VRAM", "true").lower() in ("1", "true", "yes")
            print(f"[trellis-worker] Loading {self.model_id} (low_vram={low_vram})...", flush=True)
            t0 = time.time()
            from trellis.pipelines import TrellisImageTo3DPipeline
            from trellis.utils import postprocessing_utils

            pipe = TrellisImageTo3DPipeline.from_pretrained(self.model_id)
            # We only export static GLB meshes (gaussian + mesh); drop the unused radiance field decoder.
            pipe.models.pop("slat_decoder_rf", None)
            if low_vram:
                # SparseFeatures2Mesh pins ~1.3 GB on CUDA and spikes >6 GB during 256^3 FlexiCubes;
                # run identical 256^3 FlexiCubes on CPU and move only the extracted (~3 MB) mesh to CUDA.
                mesh_dec = pipe.models.get("slat_decoder_mesh")
                if mesh_dec is not None and hasattr(mesh_dec, "mesh_extractor"):
                    from trellis.representations.mesh import SparseFeatures2Mesh

                    res = mesh_dec.mesh_extractor.res
                    use_color = mesh_dec.mesh_extractor.use_color
                    del mesh_dec.mesh_extractor
                    if torch.cuda.is_available():
                        torch.cuda.empty_cache()
                    mesh_dec.mesh_extractor = SparseFeatures2Mesh(device="cpu", res=res, use_color=use_color)
                    _patch_flexicubes_low_mem(mesh_dec.mesh_extractor.mesh_extractor)
                _patch_sparse_groupnorm_low_mem()
                _patch_subdivide_block_low_mem()
            _trim_host_ram()
            if not low_vram:
                pipe.cuda()
            self._low_vram = low_vram
            self._pipeline = pipe
            self._postprocess = postprocessing_utils
            if low_vram and not getattr(postprocessing_utils, "_emad_low_vram_patched", False):
                max_views = int(os.environ.get("EMAD_TRELLIS_BAKE_VIEWS", "56"))
                orig_render_mv = postprocessing_utils.render_multiview

                def _bounded_render_multiview(app_rep: Any, resolution: int = 512, nviews: int = 300):
                    return orig_render_mv(app_rep, resolution=resolution, nviews=min(nviews, max_views))

                postprocessing_utils.render_multiview = _bounded_render_multiview
                postprocessing_utils._emad_low_vram_patched = True
            print(f"[trellis-worker] Loaded {self.model_id} in {time.time() - t0:.1f}s", flush=True)

    @contextmanager
    def _stage_model(self, pipe: Any, key: str):
        """Move a single TRELLIS sub-model onto CUDA for its stage, then offload back to CPU."""
        model = pipe.models[key]
        if self._low_vram:
            model.to(torch.device("cuda"))
        try:
            yield model
        finally:
            if self._low_vram:
                model.to(torch.device("cpu"))
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()

    def _run_staged_pipeline(
        self,
        pil_images: list[Image.Image],
        seed: int,
        ss_params: dict[str, Any],
        slat_params: dict[str, Any],
    ) -> dict[str, Any]:
        """Run TRELLIS image-to-3D one sub-model at a time (< 3 GB peak VRAM/commit)."""
        pipe = self._pipeline
        device = torch.device("cuda")
        # Preprocess images on CPU (rembg + crop + resize to 518x518)
        proc_images = [pipe.preprocess_image(img) for img in pil_images]

        # Temporarily ensure pipe.device reports CUDA even while idle sub-models reside on CPU
        orig_cls = pipe.__class__
        class _CudaDeviceProxy(orig_cls):  # type: ignore[valid-type,misc]
            @property
            def device(self) -> torch.device:
                return device

        pipe.__class__ = _CudaDeviceProxy
        try:
            # Stage 1: DINOv2 image conditioning
            with self._stage_model(pipe, "image_cond_model"):
                cond = pipe.get_cond(proc_images)
                if len(proc_images) > 1:
                    cond["neg_cond"] = cond["neg_cond"][:1]

            torch.manual_seed(seed)
            merged_ss = {**pipe.sparse_structure_sampler_params, **ss_params}
            ss_ctx = (
                pipe.inject_sampler_multi_image("sparse_structure_sampler", len(proc_images), merged_ss.get("steps", 12), mode="stochastic")
                if len(proc_images) > 1
                else nullcontext()
            )

            # Stage 2a: Sparse structure flow model
            with self._stage_model(pipe, "sparse_structure_flow_model") as flow_model:
                reso = flow_model.resolution
                noise = torch.randn(1, flow_model.in_channels, reso, reso, reso, device=device)
                with ss_ctx:
                    z_s = pipe.sparse_structure_sampler.sample(
                        flow_model,
                        noise,
                        **cond,
                        **merged_ss,
                        verbose=True,
                    ).samples
                del noise

            # Stage 2b: Sparse structure occupancy decoder
            with self._stage_model(pipe, "sparse_structure_decoder") as decoder:
                coords = torch.argwhere(decoder(z_s) > 0)[:, [0, 2, 3, 4]].int()
                del z_s

            merged_slat = {**pipe.slat_sampler_params, **slat_params}
            slat_ctx = (
                pipe.inject_sampler_multi_image("slat_sampler", len(proc_images), merged_slat.get("steps", 12), mode="stochastic")
                if len(proc_images) > 1
                else nullcontext()
            )

            # Stage 3: Structured latent (SLat) flow model
            with self._stage_model(pipe, "slat_flow_model"):
                with slat_ctx:
                    slat = pipe.sample_slat(cond, coords, slat_params)
            del cond, coords
            if os.environ.get("EMAD_TRELLIS_UNLOAD_STAGES", "false").lower() in ("1", "true", "yes"):
                for done_key in (
                    "image_cond_model",
                    "sparse_structure_flow_model",
                    "sparse_structure_decoder",
                    "slat_flow_model",
                ):
                    pipe.models.pop(done_key, None)
                self._pipeline = None
                _trim_host_ram()

            # Stage 4: Decode mesh & gaussian representations sequentially.
            # Split SLatMeshDecoder forward() from FlexiCubes extraction so neural weights
            # are offloaded to CPU before FlexiCubes allocates its dense 256^3 extraction grid.
            outputs: dict[str, Any] = {}
            mesh_dec = pipe.models["slat_decoder_mesh"]
            if self._low_vram and hasattr(mesh_dec, "upsample") and hasattr(mesh_dec, "out_layer") and hasattr(mesh_dec, "to_representation"):
                from trellis.models.structured_latent_vae.decoder_mesh import SLatMeshDecoder

                # 4a. Run transformer torso on CUDA, then immediately offload torso + slat before 256^3 upsample
                try:
                    mesh_dec.input_layer.to(device)
                    if hasattr(mesh_dec, "pos_embedder"):
                        mesh_dec.pos_embedder.to(device)
                    mesh_dec.blocks.to(device)
                    h = super(SLatMeshDecoder, mesh_dec).forward(slat)
                finally:
                    mesh_dec.input_layer.to(torch.device("cpu"))
                    if hasattr(mesh_dec, "pos_embedder"):
                        mesh_dec.pos_embedder.to(torch.device("cpu"))
                    mesh_dec.blocks.to(torch.device("cpu"))
                slat_dtype = slat.dtype
                slat_cpu = slat.to(torch.device("cpu"))
                del slat
                torch.cuda.empty_cache()

                # 4b. Run each upsample block + out_layer one at a time on CUDA
                for block in mesh_dec.upsample:
                    try:
                        block.to(device)
                        h = block(h)
                    finally:
                        block.to(torch.device("cpu"))
                        torch.cuda.empty_cache()
                h = h.type(slat_dtype)
                try:
                    mesh_dec.out_layer.to(device)
                    h = mesh_dec.out_layer(h)
                finally:
                    mesh_dec.out_layer.to(torch.device("cpu"))
                    torch.cuda.empty_cache()

                # 4c. Run identical 256^3 FlexiCubes extraction on CPU (zero CUDA VRAM spike),
                # then move only the compact extracted mesh tensors (~3 MB) back to CUDA for to_glb.
                h_cpu = h.to(torch.device("cpu"))
                del h
                torch.cuda.empty_cache()
                n_coords = int(h_cpu.coords.shape[0])
                unload_stages = (
                    os.environ.get("EMAD_TRELLIS_UNLOAD_STAGES", "false").lower() in ("1", "true", "yes")
                    or n_coords > 300_000
                )
                if unload_stages:
                    print(
                        f"[trellis-worker] Dense mesh ({n_coords} sparse voxels); releasing completed stages to free host RAM before FlexiCubes...",
                        flush=True,
                    )
                    for done_key in (
                        "image_cond_model",
                        "sparse_structure_flow_model",
                        "sparse_structure_decoder",
                        "slat_flow_model",
                    ):
                        pipe.models.pop(done_key, None)
                    for attr in ("input_layer", "pos_embedder", "blocks", "upsample", "out_layer"):
                        if hasattr(mesh_dec, attr):
                            setattr(mesh_dec, attr, None)
                    self._pipeline = None
                _trim_host_ram()
                meshes_cpu = mesh_dec.to_representation(h_cpu)
                del h_cpu
                if unload_stages:
                    pipe.models.pop("slat_decoder_mesh", None)
                    del mesh_dec
                _trim_host_ram()
                for m in meshes_cpu:
                    m.vertices = m.vertices.to(device)
                    m.faces = m.faces.to(device)
                    if m.vertex_attrs is not None:
                        m.vertex_attrs = m.vertex_attrs.to(device)
                    if m.face_normal is not None:
                        m.face_normal = m.face_normal.to(device)
                outputs["mesh"] = meshes_cpu
                slat = slat_cpu.to(device)
                del slat_cpu
            else:
                with self._stage_model(pipe, "slat_decoder_mesh") as dec:
                    outputs["mesh"] = dec(slat)

            with self._stage_model(pipe, "slat_decoder_gs") as gs_dec:
                outputs["gaussian"] = gs_dec(slat)
            del slat
            return outputs
        finally:
            pipe.__class__ = orig_cls

    def health(self) -> dict[str, Any]:
        gpu_name = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "cpu"
        free_mb = total_mb = 0
        if torch.cuda.is_available():
            free_b, total_b = torch.cuda.mem_get_info(0)
            free_mb = round(free_b / (1024 * 1024))
            total_mb = round(total_b / (1024 * 1024))
        with self._jobs_lock:
            queued = sum(1 for j in self._jobs.values() if j.status in ("pending", "processing"))
            total_jobs = len(self._jobs)
        return {
            "status": "ok",
            "service": "emad-trellis-local-worker",
            "model": self.model_id,
            "loaded": self._pipeline is not None,
            "cudaAvailable": torch.cuda.is_available(),
            "gpu": gpu_name,
            "vramFreeMb": free_mb,
            "vramTotalMb": total_mb,
            "attnBackend": os.environ.get("ATTN_BACKEND", ""),
            "jobsDir": str(self.jobs_dir),
            "activeJobs": queued,
            "totalJobs": total_jobs,
        }

    def submit(self, payload: dict[str, Any]) -> JobRecord:
        prompt_parts = payload.get("prompt") or []
        images_bytes: list[bytes] = []
        if isinstance(prompt_parts, list):
            for part in prompt_parts:
                if not isinstance(part, dict) or part.get("type") != "image":
                    continue
                src = part.get("source") or {}
                if src.get("type") == "data" and isinstance(src.get("value"), str):
                    raw_b64 = src["value"]
                    if "," in raw_b64 and raw_b64.startswith("data:"):
                        raw_b64 = raw_b64.split(",", 1)[1]
                    images_bytes.append(base64.b64decode(raw_b64))

        if not images_bytes:
            raise ValueError(
                "At least one reference image part ({type:'image', source:{type:'data', value:'...'}}) is required for TRELLIS image-to-3D."
            )

        seed = int(payload.get("seed", 42))
        tex_size = max(512, min(2048, int(payload.get("textureSize", 1024))))
        # TRELLIS postprocessing_utils.to_glb simplify is fraction of faces REMOVED (0.90..0.96 -> compact mesh)
        mesh_target = int(payload.get("meshSimplifyTarget", 50000))
        simplify_ratio = 0.95 if mesh_target <= 25000 else 0.92 if mesh_target <= 60000 else 0.88

        job_id = f"trls_{uuid.uuid4().hex[:12]}"
        rec = JobRecord(
            job_id=job_id,
            model_id=self.model_id,
            seed=seed,
            texture_size=tex_size,
            simplify_ratio=simplify_ratio,
            images_bytes=images_bytes,
        )
        with self._jobs_lock:
            self._jobs[job_id] = rec
        self._queue.put(job_id)
        return rec

    def get(self, job_id: str) -> JobRecord | None:
        with self._jobs_lock:
            return self._jobs.get(job_id)

    def cancel(self, job_id: str) -> bool:
        with self._jobs_lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return False
            if rec.status == "pending":
                rec.cancelled = True
                rec.status = "failed"
                rec.error = "Cancelled by caller before execution"
                rec.finished_at = time.time()
                return True
            if rec.status == "processing":
                rec.cancelled = True
                return True
            return False

    def _run_loop(self) -> None:
        while True:
            job_id = self._queue.get()
            rec = self.get(job_id)
            if rec is None or rec.cancelled:
                continue
            try:
                rec.status = "processing"
                rec.progress = 10
                rec.started_at = time.time()
                self._ensure_loaded()
                rec.progress = 30

                pil_images = [Image.open(io.BytesIO(b)).convert("RGBA") for b in rec.images_bytes]
                with torch.no_grad():
                    ss_params = {"steps": 12, "cfg_strength": 7.5}
                    slat_params = {"steps": 12, "cfg_strength": 3.0}
                    if getattr(self, "_low_vram", True):
                        outputs = self._run_staged_pipeline(
                            pil_images,
                            seed=rec.seed,
                            ss_params=ss_params,
                            slat_params=slat_params,
                        )
                    elif len(pil_images) == 1:
                        outputs = self._pipeline.run(
                            pil_images[0],
                            seed=rec.seed,
                            formats=["gaussian", "mesh"],
                            sparse_structure_sampler_params=ss_params,
                            slat_sampler_params=slat_params,
                        )
                    else:
                        outputs = self._pipeline.run_multi_image(
                            pil_images,
                            seed=rec.seed,
                            formats=["gaussian", "mesh"],
                            sparse_structure_sampler_params=ss_params,
                            slat_sampler_params=slat_params,
                        )

                if rec.cancelled:
                    rec.status = "failed"
                    rec.error = "Cancelled by caller"
                    rec.finished_at = time.time()
                    continue

                rec.progress = 75
                glb = self._postprocess.to_glb(
                    outputs["gaussian"][0],
                    outputs["mesh"][0],
                    simplify=rec.simplify_ratio,
                    texture_size=rec.texture_size,
                )
                out_path = self.jobs_dir / f"{rec.job_id}.glb"
                glb.export(str(out_path))
                del glb, outputs
                rec.output_path = out_path
                rec.progress = 100
                rec.status = "completed"
                rec.finished_at = time.time()
                elapsed = rec.finished_at - (rec.started_at or rec.created_at)
                print(
                    f"[trellis-worker] Job {rec.job_id} completed in {elapsed:.1f}s -> {out_path} ({out_path.stat().st_size} bytes)",
                    flush=True,
                )
                # Free input image buffers once exported
                rec.images_bytes.clear()
            except Exception as exc:
                rec.status = "failed"
                rec.error = f"{type(exc).__name__}: {exc}"
                rec.finished_at = time.time()
                traceback.print_exc(file=sys.stderr)
            finally:
                _trim_host_ram()
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                    torch.cuda.ipc_collect()


def make_handler(backend: TrellisBackend, expected_token: str | None) -> type[BaseHTTPRequestHandler]:
    class TrellisHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            print(f"[trellis-http] {fmt % args}", flush=True)

        def _send_json(self, payload: Any, status: int = HTTPStatus.OK) -> None:
            raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def _check_auth(self) -> bool:
            if not expected_token:
                return True
            hdr = self.headers.get("Authorization", "")
            if hdr == f"Bearer {expected_token}":
                return True
            self._send_json({"error": "unauthorized"}, HTTPStatus.UNAUTHORIZED)
            return False

        def do_GET(self) -> None:
            path = unquote(urlparse(self.path).path)
            if path == "/health":
                self._send_json(backend.health())
                return
            if not self._check_auth():
                return
            parts = [p for p in path.split("/") if p]
            if len(parts) == 3 and parts[0] == "v1" and parts[1] == "jobs":
                rec = backend.get(parts[2])
                if rec is None:
                    self._send_json({"error": "job not found"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_json(
                    {
                        "jobId": rec.job_id,
                        "status": rec.status,
                        "progress": rec.progress,
                        "error": rec.error,
                    }
                )
                return
            if len(parts) == 4 and parts[0] == "v1" and parts[1] == "jobs" and parts[3] == "result":
                rec = backend.get(parts[2])
                if rec is None:
                    self._send_json({"error": "job not found"}, HTTPStatus.NOT_FOUND)
                    return
                if rec.status != "completed" or rec.output_path is None or not rec.output_path.is_file():
                    self._send_json({"error": f"job not completed (status={rec.status})"}, HTTPStatus.CONFLICT)
                    return
                url = f"/v1/jobs/{rec.job_id}/model.glb"
                self._send_json(
                    {
                        "jobId": rec.job_id,
                        "model": rec.model_id,
                        "url": url,
                        "format": "glb",
                        "files": [
                            {
                                "url": url,
                                "format": "glb",
                                "role": "pbr",
                                "contentType": "model/gltf-binary",
                            }
                        ],
                    }
                )
                return
            if len(parts) == 4 and parts[0] == "v1" and parts[1] == "jobs" and parts[3] == "model.glb":
                rec = backend.get(parts[2])
                if rec is None or rec.output_path is None or not rec.output_path.is_file():
                    self._send_json({"error": "model not found"}, HTTPStatus.NOT_FOUND)
                    return
                data = rec.output_path.read_bytes()
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "model/gltf-binary")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "private, max-age=3600")
                self.end_headers()
                self.wfile.write(data)
                return
            self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)

        def do_POST(self) -> None:
            if not self._check_auth():
                return
            path = unquote(urlparse(self.path).path)
            length = int(self.headers.get("Content-Length") or 0)
            if length > 64 * 1024 * 1024:
                self._send_json({"error": "payload too large"}, HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                return
            body = self.rfile.read(length) if length > 0 else b"{}"

            if path == "/v1/jobs":
                try:
                    payload = json.loads(body.decode("utf-8"))
                    if not isinstance(payload, dict):
                        raise ValueError("JSON body must be an object")
                    rec = backend.submit(payload)
                    self._send_json({"jobId": rec.job_id, "model": rec.model_id}, HTTPStatus.ACCEPTED)
                except ValueError as exc:
                    self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                except Exception as exc:
                    self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)
                return

            parts = [p for p in path.split("/") if p]
            if len(parts) == 4 and parts[0] == "v1" and parts[1] == "jobs" and parts[3] == "cancel":
                ok = backend.cancel(parts[2])
                self._send_json({"cancelled": ok}, HTTPStatus.OK if ok else HTTPStatus.NOT_FOUND)
                return

            self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)

    return TrellisHandler


def main() -> None:
    host = os.environ.get("EMAD_TRELLIS_HOST", "0.0.0.0")
    port = int(os.environ.get("EMAD_TRELLIS_PORT", "8890"))
    model_id = os.environ.get("EMAD_TRELLIS_MODEL", "microsoft/TRELLIS-image-large")
    jobs_dir = Path(os.environ.get("EMAD_TRELLIS_JOBS_DIR", "/mnt/d/emad-trellis/jobs"))
    token = (os.environ.get("EMAD_TRELLIS_TOKEN") or "").strip() or None
    preload = os.environ.get("EMAD_TRELLIS_PRELOAD", "false").lower() in ("1", "true", "yes")

    backend = TrellisBackend(model_id=model_id, jobs_dir=jobs_dir)
    if preload:
        backend._ensure_loaded()

    server = ThreadingHTTPServer((host, port), make_handler(backend, token))
    urls = [f"http://127.0.0.1:{port}"]
    try:
        import socket
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            local_ip = s.getsockname()[0]
            if local_ip and local_ip != "127.0.0.1":
                urls.append(f"http://{local_ip}:{port}")
    except Exception:
        pass
    print(
        f"[trellis-worker] Listening on {' | '.join(urls)} (bind={host}:{port}, model={model_id}, jobs={jobs_dir})",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
