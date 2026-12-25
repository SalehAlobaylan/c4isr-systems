"""MENA Arid & Industrial 5-Index Multi-Date Optical Engine (Sentinel-2 + HLS).

Computes deterministic surface-reflectance spectral indices tailored to arid,
low-biomass, urban, industrial, and coastal Middle Eastern environments:
  1. Burn Scars: dNBR, Relativized Burn Ratio (RBR, Parks et al.), BAIS2
  2. Wadi Flash-Flood & Sabkha Moisture: MNDWI, NDMI
  3. Urban Grading / Berm / Excavation: NDBI & Albedo Delta
  4. Hydrocarbon Soot Fallout: SWIR2/NIR darkening + NBR drop
  5. Coastal Dredging / Algal Plume Filter: NDTI & Floating Algae Index (FAI)
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Sequence
import numpy as np

EPS = 1e-6

SENSITIVITY_THRESHOLDS = {
    "rbr": {"strict": 0.25, "normal": 0.15, "sensitive": 0.08},
    "dnbr": {"strict": 0.27, "normal": 0.15, "sensitive": 0.08},
    "bais2": {"strict": 0.25, "normal": 0.15, "sensitive": 0.08},
    "mndwi_gain": {"strict": 0.25, "normal": 0.15, "sensitive": 0.08},
    "ndbi_change": {"strict": 0.22, "normal": 0.14, "sensitive": 0.08},
    "soot": {"strict": 0.25, "normal": 0.16, "sensitive": 0.10},
    "fai": {"strict": 0.05, "normal": 0.02, "sensitive": 0.01},
}


def _safe_norm_diff(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    num = a.astype(np.float64) - b.astype(np.float64)
    den = a.astype(np.float64) + b.astype(np.float64)
    out = np.full_like(num, np.nan, dtype=np.float64)
    valid = np.isfinite(num) & np.isfinite(den) & (np.abs(den) > EPS)
    out[valid] = num[valid] / den[valid]
    return out


def nbr(nir: np.ndarray, swir2: np.ndarray) -> np.ndarray:
    """Normalized Burn Ratio: (B8A/B08 - B12) / (B8A/B08 + B12)."""
    return _safe_norm_diff(nir, swir2)


def dnbr(pre_nir: np.ndarray, pre_swir2: np.ndarray, post_nir: np.ndarray, post_swir2: np.ndarray) -> np.ndarray:
    return nbr(pre_nir, pre_swir2) - nbr(post_nir, post_swir2)


def rbr(pre_nir: np.ndarray, pre_swir2: np.ndarray, post_nir: np.ndarray, post_swir2: np.ndarray) -> np.ndarray:
    """Relativized Burn Ratio (Parks et al.) — avoids division-by-zero in arid low-biomass terrain."""
    pre_v = nbr(pre_nir, pre_swir2)
    post_v = nbr(post_nir, post_swir2)
    return (pre_v - post_v) / (pre_v + 1.001)


def bais2(
    red: np.ndarray,
    re2: np.ndarray,
    re3: np.ndarray,
    nir_narrow: np.ndarray,
    swir2: np.ndarray,
) -> np.ndarray:
    """Burned Area Index for Sentinel-2 (Filipponi 2018) leveraging red-edge B06/B07/B8A + SWIR2."""
    r = np.maximum(red.astype(np.float64), EPS)
    b6 = np.maximum(re2.astype(np.float64), 0.0)
    b7 = np.maximum(re3.astype(np.float64), 0.0)
    b8a = np.maximum(nir_narrow.astype(np.float64), 0.0)
    b12 = np.maximum(swir2.astype(np.float64), 0.0)
    term1 = 1.0 - np.sqrt((b6 * b7 * b8a) / r)
    term2 = ((b12 - b8a) / np.sqrt(b12 + b8a + EPS)) + 1.0
    return term1 * term2


def mndwi(green: np.ndarray, swir1: np.ndarray) -> np.ndarray:
    """Modified Normalized Difference Water Index: (B03 - B11) / (B03 + B11)."""
    return _safe_norm_diff(green, swir1)


def ndmi(nir: np.ndarray, swir1: np.ndarray) -> np.ndarray:
    """Normalized Difference Moisture Index: (B8A/B08 - B11) / (B8A/B08 + B11)."""
    return _safe_norm_diff(nir, swir1)


def ndbi(swir1: np.ndarray, nir: np.ndarray) -> np.ndarray:
    """Normalized Difference Built-Up Index: (B11 - B8A/B08) / (B11 + B8A/B08)."""
    return _safe_norm_diff(swir1, nir)


def ndti(red: np.ndarray, green: np.ndarray) -> np.ndarray:
    """Normalized Difference Turbidity Index (coastal dredging / outfall plumes)."""
    return _safe_norm_diff(red, green)


def fai(red: np.ndarray, nir_narrow: np.ndarray, swir1: np.ndarray) -> np.ndarray:
    """Floating Algae Index (Hu 2009) — separates Red Sea Trichodesmium blooms from oil slicks."""
    # Sentinel-2 central wavelengths: B04=665nm, B8A=865nm, B11=1610nm
    slope = (865.0 - 665.0) / (1610.0 - 665.0)
    baseline = red.astype(np.float64) + (swir1.astype(np.float64) - red.astype(np.float64)) * slope
    return nir_narrow.astype(np.float64) - baseline


def hydrocarbon_soot_index(
    pre_nir: np.ndarray,
    pre_swir2: np.ndarray,
    post_nir: np.ndarray,
    post_swir2: np.ndarray,
) -> np.ndarray:
    """Detects dark hydrocarbon soot fallout / industrial burn via joint NIR+SWIR2 darkening and NBR drop."""
    nir_drop = np.clip(pre_nir.astype(np.float64) - post_nir.astype(np.float64), 0.0, 1.0)
    swir_drop = np.clip(pre_swir2.astype(np.float64) - post_swir2.astype(np.float64), 0.0, 1.0)
    nbr_drop = np.clip(dnbr(pre_nir, pre_swir2, post_nir, post_swir2), 0.0, 2.0)
    return 0.5 * (nir_drop + swir_drop) + 0.5 * nbr_drop


@dataclass
class OpticalScene:
    scene_id: str
    acquired_at: str
    bands: Dict[str, np.ndarray]
    clear_mask: np.ndarray  # True where pixel is cloud/shadow-free


def evaluate_multi_date_series(
    baseline: OpticalScene,
    compares: Sequence[OpticalScene],
    index_mode: str = "rbr",
    sensitivity: str = "normal",
) -> Dict[str, object]:
    """Compare N post-event dates against one pre-event baseline, returning
    per-date progression masks, newly affected pixel counts, and limitations."""
    if index_mode not in SENSITIVITY_THRESHOLDS:
        raise ValueError(f"Unsupported optical index mode: {index_mode}")
    if sensitivity not in ("strict", "normal", "sensitive"):
        raise ValueError(f"Unsupported sensitivity: {sensitivity}")
    threshold = SENSITIVITY_THRESHOLDS[index_mode][sensitivity]

    cumulative_hit = np.zeros_like(baseline.clear_mask, dtype=bool)
    dates_out: List[Dict[str, object]] = []

    for scene in compares:
        joint_clear = baseline.clear_mask & scene.clear_mask
        if index_mode == "rbr":
            score = rbr(baseline.bands["nir"], baseline.bands["swir2"], scene.bands["nir"], scene.bands["swir2"])
            hit = joint_clear & np.isfinite(score) & (score >= threshold)
        elif index_mode == "dnbr":
            score = dnbr(baseline.bands["nir"], baseline.bands["swir2"], scene.bands["nir"], scene.bands["swir2"])
            hit = joint_clear & np.isfinite(score) & (score >= threshold)
        elif index_mode == "bais2":
            pre_b = bais2(baseline.bands["red"], baseline.bands["re2"], baseline.bands["re3"], baseline.bands["nir"], baseline.bands["swir2"])
            post_b = bais2(scene.bands["red"], scene.bands["re2"], scene.bands["re3"], scene.bands["nir"], scene.bands["swir2"])
            score = post_b - pre_b
            hit = joint_clear & np.isfinite(score) & (score >= threshold)
        elif index_mode == "mndwi_gain":
            score = mndwi(scene.bands["green"], scene.bands["swir1"]) - mndwi(baseline.bands["green"], baseline.bands["swir1"])
            hit = joint_clear & np.isfinite(score) & (score >= threshold)
        elif index_mode == "ndbi_change":
            score = np.abs(ndbi(scene.bands["swir1"], scene.bands["nir"]) - ndbi(baseline.bands["swir1"], baseline.bands["nir"]))
            hit = joint_clear & np.isfinite(score) & (score >= threshold)
        elif index_mode == "soot":
            score = hydrocarbon_soot_index(baseline.bands["nir"], baseline.bands["swir2"], scene.bands["nir"], scene.bands["swir2"])
            hit = joint_clear & np.isfinite(score) & (score >= threshold)
        else:  # fai
            score = fai(scene.bands["red"], scene.bands["nir"], scene.bands["swir1"])
            hit = scene.clear_mask & np.isfinite(score) & (score >= threshold)

        newly_affected = hit & (~cumulative_hit)
        cumulative_hit |= hit
        valid_pixels = int(joint_clear.sum())
        dates_out.append({
            "sceneId": scene.scene_id,
            "acquiredAt": scene.acquired_at,
            "validPixels": valid_pixels,
            "affectedPixels": int(hit.sum()),
            "newlyAffectedPixels": int(newly_affected.sum()),
            "cumulativeAffectedPixels": int(cumulative_hit.sum()),
            "meanScore": round(float(np.nanmean(score[joint_clear])), 6) if valid_pixels > 0 else None,
        })

    return {
        "schema": "emad.arid-optical-series.v1",
        "indexMode": index_mode,
        "sensitivity": sensitivity,
        "threshold": threshold,
        "baselineSceneId": baseline.scene_id,
        "baselineAcquiredAt": baseline.acquired_at,
        "dates": dates_out,
        "totalCumulativePixels": int(cumulative_hit.sum()),
        "limitations": [
            "Spectral indices are derived physical reflectance indicators, not verified causal attribution.",
            "Cloud, shadow and bright-sand masking residual errors remain possible.",
        ],
    }


def build_timelapse_gif(rgb_frames: Sequence[np.ndarray], output_path: Path, duration_ms: int = 600) -> Path:
    """Assemble RGB uint8 frames (H, W, 3) into a deterministic animated GIF."""
    from PIL import Image  # optional runtime dependency

    if not rgb_frames:
        raise ValueError("At least one RGB frame is required for time-lapse export")
    images = [Image.fromarray(np.asarray(frame, dtype=np.uint8), mode="RGB") for frame in rgb_frames]
    output_path.parent.mkdir(parents=True, exist_ok=True)
    images[0].save(output_path, save_all=True, append_images=images[1:], duration=duration_ms, loop=0)
    return output_path
