"""MENA Global Radar Change Engine: NISAR L-Band GSLC CCD + Local Dual-Pol PWTT.

Implements:
  1. Multi-looked complex coherence |gamma| on geocoded SLC stacks (NISAR GSLC / CDSE S1_SLC_BURST).
  2. 3-pass baseline delta AND >=4-pass temporal coherence Z-score with:
     - Arid baseline floor (masks chronic Nafud dunes & wet sabkha),
     - Asir topographic layover/shadow mask,
     - Red Sea low-latitude ionospheric scintillation streak guard,
     - Aeolian sand-drift corridor encroachment flagging along road/rail buffers.
  3. Local CPU Dual-Pol Pixel-Wise T-Test (PWTT, Ballinger arXiv:2405.06323) on
     OPERA RTC-S1 / Sentinel-1C/1D VV+VH backscatter stacks without Google Earth Engine.
"""
from __future__ import annotations

from typing import Dict, Optional, Sequence, Tuple
import numpy as np

EPS = 1e-12


def _box_mean(arr: np.ndarray, window: int) -> np.ndarray:
    """Fast deterministic 2D boxcar mean via summed-area table (works on complex or float)."""
    if window <= 1:
        return arr.astype(np.complex128 if np.iscomplexobj(arr) else np.float64)
    pad = window // 2
    padded = np.pad(arr, ((pad, pad), (pad, pad)), mode="reflect")
    cs = np.cumsum(np.cumsum(padded, axis=0), axis=1)
    h, w = arr.shape
    # Sum over [y..y+window-1, x..x+window-1]
    padded_cs = np.pad(cs, ((1, 0), (1, 0)), mode="constant", constant_values=0)
    total = (
        padded_cs[window : window + h, window : window + w]
        - padded_cs[0:h, window : window + w]
        - padded_cs[window : window + h, 0:w]
        + padded_cs[0:h, 0:w]
    )
    return total / float(window * window)


def compute_complex_coherence(s1: np.ndarray, s2: np.ndarray, window: int = 5, unbiased: bool = True) -> np.ndarray:
    """Compute multi-looked sample complex coherence |gamma| in [0, 1] with optional
    finite-look estimation bias correction so pure-noise dunes stay near zero."""
    c1 = np.asarray(s1, dtype=np.complex128)
    c2 = np.asarray(s2, dtype=np.complex128)
    num = np.abs(_box_mean(c1 * np.conj(c2), window))
    p1 = np.real(_box_mean(c1 * np.conj(c1), window))
    p2 = np.real(_box_mean(c2 * np.conj(c2), window))
    den = np.sqrt(np.maximum(p1 * p2, EPS))
    raw = np.clip(num / den, 0.0, 1.0)
    if not unbiased or window <= 1:
        return raw
    n_looks = float(window * window)
    bias = (1.0 - raw * raw) / np.sqrt(2.0 * n_looks)
    return np.clip(raw - bias, 0.0, 1.0)


def detect_ionospheric_streaks(coherence_map: np.ndarray, streak_std_threshold: float = 0.22) -> bool:
    """Detect Red Sea / low-latitude L-band ionospheric scintillation azimuth banding
    by checking column-vs-row profile anisotropy across the coherence scene."""
    if coherence_map.shape[0] < 8 or coherence_map.shape[1] < 8:
        return False
    col_means = np.nanmean(coherence_map, axis=0)
    row_means = np.nanmean(coherence_map, axis=1)
    anisotropy = abs(float(np.nanstd(col_means)) - float(np.nanstd(row_means)))
    return anisotropy >= streak_std_threshold


def evaluate_nisar_ccd(
    slc_passes: Sequence[np.ndarray],
    window: int = 5,
    baseline_floor: float = 0.45,
    loss_threshold: float = 0.22,
    z_threshold: float = 2.5,
    layover_shadow_mask: Optional[np.ndarray] = None,
    corridor_mask: Optional[np.ndarray] = None,
) -> Dict[str, object]:
    """Run 3-pass baseline coherence subtraction or >=4-pass temporal coherence Z-score.

    `slc_passes` must be chronologically ordered geocoded complex arrays [t0, t1, ..., t_k],
    where the final pair (t_{k-1}, t_k) brackets the event window and all earlier
    consecutive pairs establish the pre-event stability baseline.
    """
    if len(slc_passes) < 3:
        raise ValueError("NISAR CCD requires at least 3 geocoded passes (pre-event baseline + co-event pair)")

    pair_coherences = [
        compute_complex_coherence(slc_passes[i], slc_passes[i + 1], window=window)
        for i in range(len(slc_passes) - 1)
    ]
    pre_stack = np.stack(pair_coherences[:-1], axis=0)
    co_event = pair_coherences[-1]
    base_mean = np.mean(pre_stack, axis=0)
    coherence_loss = base_mean - co_event

    valid = np.ones_like(co_event, dtype=bool)
    if layover_shadow_mask is not None:
        valid &= ~np.asarray(layover_shadow_mask, dtype=bool)
    stable_surface = valid & (base_mean >= baseline_floor)

    if pre_stack.shape[0] >= 2:
        base_std = np.maximum(np.std(pre_stack, axis=0), 0.05)
        z_score = coherence_loss / base_std
        disturbed = stable_surface & (coherence_loss >= loss_threshold) & (z_score >= z_threshold)
        mode = "multi_pass_temporal_zscore"
    else:
        z_score = None
        disturbed = stable_surface & (coherence_loss >= loss_threshold)
        mode = "three_pass_baseline_delta"

    ionospheric_flag = detect_ionospheric_streaks(co_event)
    sand_drift_corridor_pixels = 0
    if corridor_mask is not None:
        sand_drift_corridor_pixels = int((disturbed & np.asarray(corridor_mask, dtype=bool)).sum())

    return {
        "schema": "emad.nisar-ccd.v1",
        "mode": mode,
        "passCount": len(slc_passes),
        "windowPixels": window,
        "baselineMeanCoherence": round(float(np.mean(base_mean[valid])) if valid.any() else 0.0, 4),
        "coEventMeanCoherence": round(float(np.mean(co_event[valid])) if valid.any() else 0.0, 4),
        "stablePixels": int(stable_surface.sum()),
        "disturbedPixels": int(disturbed.sum()),
        "sandDriftCorridorPixels": sand_drift_corridor_pixels,
        "ionosphericScintillationFlag": ionospheric_flag,
        "disturbedMask": disturbed,
        "coherenceLoss": coherence_loss,
        "zScore": z_score,
        "limitations": [
            "Coherence loss indicates physical radar-phase decorrelation (construction, vehicle tracks, moisture, wind-blown sand or structural damage), not verified causal attribution.",
            "Low-latitude L-band passes may exhibit ionospheric scintillation streaks; check ionosphericScintillationFlag before operational action.",
        ],
    }


def _welch_t(pre_stack: np.ndarray, post_stack: np.ndarray) -> np.ndarray:
    """Pixel-wise two-sample Welch t-statistic in log backscatter (dB)."""
    pre = np.asarray(pre_stack, dtype=np.float64)
    post = np.asarray(post_stack, dtype=np.float64)
    n1, n2 = pre.shape[0], post.shape[0]
    if n1 < 2 or n2 < 1:
        raise ValueError("PWTT requires at least 2 pre-event and 1 post-event SAR acquisitions")
    m1 = np.nanmean(pre, axis=0)
    m2 = np.nanmean(post, axis=0)
    v1 = np.nanvar(pre, axis=0, ddof=1)
    v2 = np.nanvar(post, axis=0, ddof=1) if n2 >= 2 else v1
    se = np.sqrt(np.maximum(v1 / n1 + v2 / n2, 1e-4))
    return (m2 - m1) / se


def evaluate_sar_pwtt(
    pre_vv_db: np.ndarray,
    pre_vh_db: np.ndarray,
    post_vv_db: np.ndarray,
    post_vh_db: np.ndarray,
    t_threshold: float = 3.0,
    smooth_window: int = 3,
) -> Dict[str, object]:
    """Local CPU Dual-Pol Pixel-Wise T-Test (Ballinger arXiv:2405.06323) for
    OPERA RTC-S1 / Sentinel-1C/1D urban and infrastructure damage detection."""
    t_vv = np.abs(_welch_t(pre_vv_db, post_vv_db))
    t_vh = np.abs(_welch_t(pre_vh_db, post_vh_db))
    fused = np.maximum(t_vv, t_vh)
    smoothed = _box_mean(fused, smooth_window) if smooth_window > 1 else fused
    flagged = np.isfinite(smoothed) & (smoothed >= t_threshold)
    return {
        "schema": "emad.sar-pwtt.v1",
        "preCount": int(np.asarray(pre_vv_db).shape[0]),
        "postCount": int(np.asarray(post_vv_db).shape[0]),
        "tThreshold": t_threshold,
        "flaggedPixels": int(flagged.sum()),
        "maxTScore": round(float(np.nanmax(smoothed)) if smoothed.size else 0.0, 4),
        "tScoreMap": smoothed,
        "flaggedMask": flagged,
        "limitations": [
            "PWTT backscatter t-score is a statistical radar-amplitude change indicator, not verified structural damage attribution.",
            "Keep raster pixel scores separate from OSM/GHS building footprints unless explicitly joined to an admitted building layer.",
        ],
    }
