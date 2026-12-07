#!/usr/bin/env python3
"""Quick CUDA & Microsoft TRELLIS import check."""
import os
import sys

os.environ.setdefault("ATTN_BACKEND", "xformers")
os.environ.setdefault("SPCONV_ALGO", "native")
if "/opt/TRELLIS" not in sys.path:
    sys.path.insert(0, "/opt/TRELLIS")

import torch
import xformers
import kaolin
import nvdiffrast
import diffoctreerast
import diff_gaussian_rasterization
import spconv
from trellis.pipelines import TrellisImageTo3DPipeline
from trellis.utils import postprocessing_utils

print(
    f"ALL_TRELLIS_IMPORTS_OK | torch={torch.__version__} | "
    f"cuda={torch.cuda.is_available()} | gpu={torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'none'} | "
    f"pipeline={TrellisImageTo3DPipeline.__name__} | to_glb={callable(postprocessing_utils.to_glb)}"
)
