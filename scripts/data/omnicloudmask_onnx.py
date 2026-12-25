"""Zero-PyTorch CPU-only OmniCloudMask ONNX runtime + arid desert sand guard.

Never imports PyTorch or downloads weights at runtime. When a SHA-256-pinned
ONNX model is provisioned locally, runs deterministic CPUExecutionProvider
inference; otherwise falls back to an arid-safe SCL + bright-sand spectral
guard so bright desert sand / sabkha salt flats are not falsely discarded as cloud.
"""
from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Dict, Optional, Tuple
import numpy as np


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(262144), b""):
            h.update(chunk)
    return h.hexdigest()


def arid_sand_scl_clear_mask(
    scl: np.ndarray,
    blue: Optional[np.ndarray] = None,
    swir1: Optional[np.ndarray] = None,
    swir2: Optional[np.ndarray] = None,
) -> np.ndarray:
    """Standard Sen2Cor SCL clear classes (4=veg, 5=bare soil, 6=water) enhanced
    with a bright-sand/sabkha rescue guard: bright desert sand exhibits very high
    SWIR reflectance (B11 > 0.25, B11/B02 > 1.35) whereas liquid/ice clouds absorb
    in SWIR relative to blue."""
    clear = np.isin(scl, [4, 5, 6])
    if blue is not None and swir1 is not None:
        # Rescue SCL class 8/9 (medium/high prob cloud) pixels that are spectrally bright desert sand
        suspect_cloud = np.isin(scl, [8, 9])
        b = np.maximum(blue.astype(np.float64), 1e-4)
        s1 = swir1.astype(np.float64)
        sand_like = suspect_cloud & np.isfinite(s1) & (s1 > 0.25) & ((s1 / b) > 1.35)
        if swir2 is not None:
            sand_like &= np.isfinite(swir2) & (swir2 > 0.20)
        clear = clear | sand_like
    return clear


class OmniCloudMaskCPU:
    def __init__(self, model_path: Path, expected_sha256: str, intra_threads: int = 2):
        if not model_path.is_file():
            raise FileNotFoundError(f"Pinned OmniCloudMask ONNX model not found: {model_path}")
        actual = sha256_file(model_path)
        if actual.lower() != expected_sha256.lower():
            raise ValueError(f"OmniCloudMask ONNX SHA-256 mismatch: expected {expected_sha256}, got {actual}")
        import onnxruntime as ort  # CPU-only wheel; no PyTorch required

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, int(intra_threads))
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.model_sha256 = actual
        self.session = ort.InferenceSession(str(model_path), sess_options=opts, providers=["CPUExecutionProvider"])
        self.input_name = self.session.get_inputs()[0].name

    def predict_clear_mask(self, red: np.ndarray, green: np.ndarray, nir: np.ndarray, patch_size: int = 512) -> np.ndarray:
        """Predict binary clear mask (True = clear, False = cloud/shadow) over (H, W) reflectance."""
        stack = np.stack([red, green, nir], axis=0).astype(np.float32)
        h, w = red.shape
        clear = np.ones((h, w), dtype=bool)
        for y0 in range(0, h, patch_size):
            for x0 in range(0, w, patch_size):
                y1, x1 = min(h, y0 + patch_size), min(w, x0 + patch_size)
                patch = np.nan_to_num(stack[:, y0:y1, x0:x1], nan=0.0)
                # Per-band dynamic Z-score normalization matching OmniCloudMask preprocessing
                mean = patch.mean(axis=(1, 2), keepdims=True)
                std = np.maximum(patch.std(axis=(1, 2), keepdims=True), 1e-5)
                norm = ((patch - mean) / std)[None, ...]  # (1, 3, ph, pw)
                logits = self.session.run(None, {self.input_name: norm})[0]
                classes = np.argmax(logits[0], axis=0)  # class 0 == clear
                clear[y0:y1, x0:x1] = classes == 0
        return clear


def compute_clear_mask(
    scl: np.ndarray,
    red: np.ndarray,
    green: np.ndarray,
    nir: np.ndarray,
    blue: Optional[np.ndarray] = None,
    swir1: Optional[np.ndarray] = None,
    swir2: Optional[np.ndarray] = None,
    model_path: Optional[Path] = None,
    expected_sha256: Optional[str] = None,
) -> Tuple[np.ndarray, Dict[str, object]]:
    """Run pinned CPU ONNX OmniCloudMask if provisioned; otherwise use deterministic
    SCL + arid desert bright-sand guard, recording exact provenance metadata."""
    if model_path is not None and expected_sha256:
        runner = OmniCloudMaskCPU(model_path, expected_sha256)
        mask = runner.predict_clear_mask(red, green, nir)
        return mask, {
            "maskMethod": "omnicloudmask_onnx_cpu",
            "modelSha256": runner.model_sha256,
            "clearFraction": round(float(mask.mean()), 6),
        }
    mask = arid_sand_scl_clear_mask(scl, blue=blue, swir1=swir1, swir2=swir2)
    return mask, {
        "maskMethod": "scl_arid_sand_guard",
        "modelSha256": None,
        "clearFraction": round(float(mask.mean()), 6),
    }
