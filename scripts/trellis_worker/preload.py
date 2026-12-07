#!/usr/bin/env python3
"""Pre-download Microsoft TRELLIS weights, DINOv2, and rembg u2net into D:\\emad-trellis\\cache."""
import os
import sys
import time

os.environ.setdefault("ATTN_BACKEND", "xformers")
os.environ.setdefault("SPCONV_ALGO", "native")
if "/opt/TRELLIS" not in sys.path:
    sys.path.insert(0, "/opt/TRELLIS")

model_id = os.environ.get("EMAD_TRELLIS_MODEL", "microsoft/TRELLIS-image-large")
print(f"[preload] Downloading {model_id} into HF_HOME={os.environ.get('HF_HOME')} ...", flush=True)
t0 = time.time()

from trellis.pipelines import TrellisImageTo3DPipeline
import rembg

pipe = TrellisImageTo3DPipeline.from_pretrained(model_id)
print(f"[preload] Pipeline loaded in {time.time() - t0:.1f}s", flush=True)

# Pre-warm rembg u2net model into U2NET_HOME
t1 = time.time()
session = rembg.new_session("u2net")
print(f"[preload] rembg u2net ready in {time.time() - t1:.1f}s (U2NET_HOME={os.environ.get('U2NET_HOME')})", flush=True)
del pipe, session
print(f"[preload] DONE in {time.time() - t0:.1f}s", flush=True)
