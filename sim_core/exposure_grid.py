"""Binary 2D exposure & consequence grid packer (EMADEXP1) for live Web Worker probes."""
from __future__ import annotations

import math
import struct
from typing import Any

import numpy as np

MAGIC = b"EMADEXP1"
HEADER_STRUCT = struct.Struct("<8s2H4dfI")  # magic(8), nx(H), ny(H), bounds(4d), cellAreaM2(f), flags(I) = 52B

FLAG_POP = 1 << 0
FLAG_LAND_COVER = 1 << 1
FLAG_BUILT_RATIO = 1 << 2
FLAG_DEBRIS_RISK = 1 << 3


def encode_exposure_grid_arrays(
    bounds: tuple[float, float, float, float],
    world_pop: np.ndarray,
    land_cover: np.ndarray,
    built_ratio: np.ndarray,
    debris_risk: np.ndarray,
    *,
    flags: int = FLAG_POP | FLAG_LAND_COVER | FLAG_BUILT_RATIO | FLAG_DEBRIS_RISK,
) -> bytes:
    """Pack matching 2D arrays (ny, nx) into little-endian EMADEXP1 bytes (52 + 8*nx*ny)."""
    w, s, e, n = (float(v) for v in bounds)
    if w >= e or s >= n:
        raise ValueError("Exposure grid requires valid WGS84 bounds")
    wp = np.asarray(world_pop, dtype="<f4")
    if wp.ndim != 2:
        raise ValueError("Exposure arrays must be 2D (ny, nx)")
    ny, nx = wp.shape
    if nx < 2 or ny < 2 or nx > 1024 or ny > 1024:
        raise ValueError(f"Unsupported exposure grid shape {(ny, nx)}")

    lc = np.asarray(land_cover, dtype=np.uint8).reshape(ny, nx)
    br = np.asarray(built_ratio, dtype=np.uint8).reshape(ny, nx)
    dr = np.asarray(debris_risk, dtype="<u2").reshape(ny, nx)

    lat_mid = 0.5 * (s + n)
    dx_m = (e - w) / nx * 111319.49 * max(0.2, math.cos(math.radians(lat_mid)))
    dy_m = (n - s) / ny * 111132.92
    cell_area_m2 = float(max(1.0, dx_m * dy_m))

    header = HEADER_STRUCT.pack(MAGIC, nx, ny, w, s, e, n, cell_area_m2, int(flags))
    return b"".join([header, wp.tobytes(), lc.tobytes(), br.tobytes(), dr.tobytes()])


def encode_environment_exposure_grid(env: Any, *, nx: int = 128, ny: int = 128) -> bytes:
    """Sample an EnvironmentModel into an aligned EMADEXP1 grid."""
    w, s, e, n = env.bounds_wgs84
    lons = np.linspace(w + (e - w) / (2.0 * nx), e - (e - w) / (2.0 * nx), nx, dtype=np.float64)
    # North-to-south top-down raster order
    lats = np.linspace(n - (n - s) / (2.0 * ny), s + (n - s) / (2.0 * ny), ny, dtype=np.float64)
    llon, llat = np.meshgrid(lons, lats)

    flags = FLAG_BUILT_RATIO | FLAG_LAND_COVER | FLAG_DEBRIS_RISK
    if getattr(env, "worldpop", None) is not None:
        flags |= FLAG_POP
        raw_pop = env.worldpop.sample_lonlat(llon, llat)
        lat_mid = 0.5 * (s + n)
        cell_area = max(
            1.0,
            ((e - w) / nx * 111319.49 * max(0.2, math.cos(math.radians(lat_mid))))
            * ((n - s) / ny * 111132.92),
        )
        scale = cell_area / max(1.0, env.worldpop.cell_area_m2)
        world_pop = np.maximum(0.0, raw_pop * scale).astype("<f4")
    else:
        world_pop = np.zeros((ny, nx), dtype="<f4")

    obs = env.obstruction_grid()
    east, north, _ = env.geodetic_to_enu_arrays(llon, llat, np.full_like(llon, env.up_median))
    b_heights = obs.building_height_at(east, north)
    built_mask = np.where(b_heights > 0.5, np.clip(b_heights / 45.0, 0.25, 1.0), 0.0)
    built_ratio = np.clip(np.round(built_mask * 255.0), 0, 255).astype(np.uint8)

    if getattr(env, "worldpop", None) is None:
        # Derive transparent relative exposure density proxy from built footprint intensity
        world_pop = (built_mask * 12.0).astype("<f4")

    # LandCover simple categorical proxy (50=built, 80=water, 60=open bare)
    land_cover = np.where(built_ratio > 20, 50, 60).astype(np.uint8)
    gebco = getattr(env, "gebco", None)
    if gebco is not None:
        _, is_sea = gebco.sample_lonlat(llon, llat)
        land_cover = np.where(is_sea, 80, land_cover).astype(np.uint8)

    # Initial static hazard/obstruction baseline risk normalized 0..65535
    debris_risk = np.clip(np.round(built_mask * 32000.0), 0, 65535).astype("<u2")
    return encode_exposure_grid_arrays((w, s, e, n), world_pop, land_cover, built_ratio, debris_risk, flags=flags)


def decode_exposure_grid(raw: bytes) -> dict[str, Any]:
    """Decode and verify an EMADEXP1 binary buffer."""
    if len(raw) < HEADER_STRUCT.size:
        raise ValueError("EMADEXP1 buffer smaller than 52-byte header")
    magic, nx, ny, w, s, e, n, cell_area_m2, flags = HEADER_STRUCT.unpack_from(raw, 0)
    if magic != MAGIC:
        raise ValueError(f"Invalid EMADEXP1 magic: {magic!r}")
    if nx < 2 or ny < 2 or nx > 1024 or ny > 1024:
        raise ValueError(f"Invalid EMADEXP1 dimensions {nx}x{ny}")
    if w >= e or s >= n:
        raise ValueError("Invalid EMADEXP1 bounds")
    n_cells = int(nx) * int(ny)
    expected = HEADER_STRUCT.size + n_cells * 8
    if len(raw) != expected:
        raise ValueError(f"EMADEXP1 size mismatch: expected {expected}, got {len(raw)}")
    off = HEADER_STRUCT.size
    wp = np.frombuffer(raw, dtype="<f4", count=n_cells, offset=off).reshape(ny, nx)
    off += n_cells * 4
    lc = np.frombuffer(raw, dtype=np.uint8, count=n_cells, offset=off).reshape(ny, nx)
    off += n_cells
    br = np.frombuffer(raw, dtype=np.uint8, count=n_cells, offset=off).reshape(ny, nx)
    off += n_cells
    dr = np.frombuffer(raw, dtype="<u2", count=n_cells, offset=off).reshape(ny, nx)
    return {
        "nx": nx,
        "ny": ny,
        "bounds": (w, s, e, n),
        "cellAreaM2": float(cell_area_m2),
        "flags": int(flags),
        "worldPop": wp,
        "landCover": lc,
        "builtRatio": br,
        "debrisRisk": dr,
    }
