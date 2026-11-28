"""Vectorized 3D Smoke/Thermal Plume Optical Extinction (FIRMS / Public Hazards).

Computes Beer-Lambert optical transmittance through localized thermal/wildfire
smoke columns (``thermal_smoke_plume``) for EO/IR sensors while leaving RF radar
and acoustic modalities unaffected, proving multi-modal sensor complementarity
in both ``sensor_coverage`` (polar viewshed scaling) and ``salvo_defense``
(point-to-point EO/IR detection Pd and thermal decoy discrimination SNR).
"""
from __future__ import annotations

import math
from typing import Iterable

import numpy as np

from .world_context import WorldHazardZone


def ray_smoke_transmittance(
    sensor_enu: np.ndarray | list[float],
    targets_enu: np.ndarray | list[float],
    plumes: Iterable[WorldHazardZone] | None,
) -> np.ndarray:
    """Compute Beer-Lambert EO/IR transmittance in (0.08, 1.0] from ``sensor_enu`` to ``targets_enu``.

    ``targets_enu`` may be shape ``(3,)`` or ``(N, 3)``. Always returns a 1D float64
    array of length ``N`` (length 1 for a single target).
    """
    s = np.asarray(sensor_enu, dtype=np.float64).reshape(3)
    t_arr = np.asarray(targets_enu, dtype=np.float64)
    if t_arr.ndim == 1:
        t_arr = t_arr.reshape(1, 3)
    n = t_arr.shape[0]
    active = [p for p in (plumes or []) if p.is_smoke_plume and p.center_enu is not None]
    if n == 0 or not active:
        return np.ones(n, dtype=np.float64)

    dx = t_arr[:, 0] - s[0]
    dy = t_arr[:, 1] - s[1]
    dz = t_arr[:, 2] - s[2]
    horiz2 = dx * dx + dy * dy
    dist3 = np.sqrt(horiz2 + dz * dz)

    optical_depth = np.zeros(n, dtype=np.float64)
    for pl in active:
        cx, cy, cz = float(pl.center_enu[0]), float(pl.center_enu[1]), float(pl.center_enu[2])
        r = max(10.0, float(pl.radius_m))
        top_z = cz + max(50.0, float(pl.plume_top_agl_m))
        beta = max(0.0, float(pl.extinction_beta_km_inv))
        if beta <= 0.0:
            continue

        fx = s[0] - cx
        fy = s[1] - cy
        c = fx * fx + fy * fy - r * r
        b = 2.0 * (fx * dx + fy * dy)
        disc = b * b - 4.0 * horiz2 * c

        # Handle nearly vertical rays inside the cylinder
        inside_vert = (horiz2 <= 1e-4) & (c <= 0.0)
        hit = (horiz2 > 1e-4) & (disc > 0.0)

        u0 = np.zeros(n, dtype=np.float64)
        u1 = np.zeros(n, dtype=np.float64)
        if np.any(hit):
            sq = np.sqrt(np.maximum(disc[hit], 0.0))
            denom = 2.0 * horiz2[hit]
            r0 = np.clip((-b[hit] - sq) / denom, 0.0, 1.0)
            r1 = np.clip((-b[hit] + sq) / denom, 0.0, 1.0)
            u0[hit] = r0
            u1[hit] = r1
        if np.any(inside_vert):
            u0[inside_vert] = 0.0
            u1[inside_vert] = 1.0

        valid = u1 > u0 + 1e-6
        if not np.any(valid):
            continue

        # Vertically clip [u0, u1] to ray segment below plume top_z
        z0 = s[2] + u0[valid] * dz[valid]
        z1 = s[2] + u1[valid] * dz[valid]
        below0 = z0 <= top_z
        below1 = z1 <= top_z
        frac_below = np.zeros(np.sum(valid), dtype=np.float64)
        both_below = below0 & below1
        frac_below[both_below] = 1.0
        cross = below0 ^ below1
        if np.any(cross):
            # Linear fraction of [z0, z1] below top_z
            z_span = np.abs(z1[cross] - z0[cross])
            low_z = np.minimum(z0[cross], z1[cross])
            frac_below[cross] = np.clip((top_z - low_z) / np.maximum(z_span, 1e-3), 0.0, 1.0)

        path_m = (u1[valid] - u0[valid]) * dist3[valid] * frac_below
        optical_depth[valid] += beta * (path_m / 1000.0)

    return np.clip(np.exp(-optical_depth), 0.08, 1.0)


def azimuth_smoke_range_scale(
    sensor_east: float,
    sensor_north: float,
    sensor_up: float,
    az_rad: np.ndarray | list[float],
    max_range_m: float,
    plumes: Iterable[WorldHazardZone] | None,
) -> np.ndarray:
    """Vectorized directional EO/IR range multiplier in [0.18, 1.0] across polar azimuths.

    Follows the same azimuth convention as ``sensor_coverage.contracts.jammer_range_scale``
    (radians clockwise from north: ``ux = sin(az)``, ``uy = cos(az)``).
    """
    az = np.asarray(az_rad, dtype=np.float64)
    active = [p for p in (plumes or []) if p.is_smoke_plume and p.center_enu is not None]
    if az.size == 0 or not active:
        return np.ones_like(az, dtype=np.float64)

    ux = np.sin(az)
    uy = np.cos(az)
    rng = max(100.0, float(max_range_m))
    tau_depth = np.zeros_like(az, dtype=np.float64)

    for pl in active:
        cx, cy, cz = float(pl.center_enu[0]), float(pl.center_enu[1]), float(pl.center_enu[2])
        # If the sensor itself is far above the smoke plume top, horizontal viewshed is mostly clear
        if sensor_up > cz + max(150.0, float(pl.plume_top_agl_m)) + 250.0:
            continue
        r = max(10.0, float(pl.radius_m))
        beta = max(0.0, float(pl.extinction_beta_km_inv))
        if beta <= 0.0:
            continue

        dx = cx - float(sensor_east)
        dy = cy - float(sensor_north)
        d2 = dx * dx + dy * dy
        t_proj = dx * ux + dy * uy
        d_perp2 = d2 - t_proj * t_proj
        hit = (d_perp2 < r * r) & (t_proj > -r)
        if not np.any(hit):
            continue

        half_chord = np.sqrt(np.maximum(0.0, r * r - d_perp2[hit]))
        t_enter = np.maximum(0.0, t_proj[hit] - half_chord)
        t_exit = np.minimum(rng, t_proj[hit] + half_chord)
        chord_m = np.maximum(0.0, t_exit - t_enter)
        tau_depth[hit] += beta * (chord_m / 1000.0)

    return np.clip(np.exp(-0.45 * tau_depth), 0.18, 1.0)
