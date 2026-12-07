"""Build 9 normalized RGBA strata plates and hex siting score JSON (deconstruct-masks-v1)."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import zipfile

import fiona
import numpy as np
import rasterio
from rasterio.crs import CRS
from rasterio.features import rasterize
from rasterio.transform import from_bounds
from rasterio.warp import Resampling, reproject
from shapely.geometry import shape

_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

import environment_library as library
from pmtiles_v3 import encode_rgba_png, extract_verified_member

RECIPE = "deconstruct-masks-v1"
DEFAULT_SIZE = 256
MAX_DISPLAY_BYTES = 16 << 20
_ALLOWED_DECONSTRUCT_LAYERS = frozenset(
    {"surface", "ground", "geoid", "imagery", "land-cover", "radar", "buildings", "roads", "water"}
)


def deconstruct_toolchain() -> str:
    versions = {
        "environment": library.toolchain(),
        "prepare_deconstruct_masks": library.file_digest(Path(__file__))[0],
        "pmtiles_v3": library.file_digest(Path(__file__).with_name("pmtiles_v3.py"))[0],
    }
    return hashlib.sha256(library.encoded(versions)).hexdigest()


def _resample_band(
    path: Path,
    bounds: tuple[float, float, float, float],
    width: int,
    height: int,
    *,
    band_idx: int = 1,
    categorical: bool = False,
) -> np.ndarray:
    w, s, e, n = bounds
    dst_transform = from_bounds(w, s, e, n, width, height)
    dst = np.full((height, width), np.nan, dtype=np.float32)
    with rasterio.open(path) as src:
        reproject(
            source=rasterio.band(src, band_idx),
            destination=dst,
            src_transform=src.transform,
            src_crs=src.crs,
            src_nodata=src.nodata,
            dst_transform=dst_transform,
            dst_crs=CRS.from_epsg(4326),
            dst_nodata=np.nan,
            resampling=Resampling.nearest if categorical else Resampling.bilinear,
        )
        if not categorical:
            scale = float(src.scales[band_idx - 1])
            offset = float(src.offsets[band_idx - 1])
            if scale != 1.0 or offset != 0.0:
                dst = np.where(np.isfinite(dst), dst * scale + offset, np.nan).astype(np.float32)
    return dst


def _normalize_mask(arr: np.ndarray, *, lo_pct: float = 2.0, hi_pct: float = 98.0) -> np.ndarray:
    valid = np.isfinite(arr)
    out = np.zeros(arr.shape, dtype=np.float32)
    if not np.any(valid):
        return out
    vals = arr[valid]
    lo = float(np.percentile(vals, lo_pct))
    hi = float(np.percentile(vals, hi_pct))
    span = hi - lo if hi > lo + 1e-6 else 1.0
    out[valid] = np.clip((vals - lo) / span, 0.0, 1.0)
    return out


def _rgba_from_intensity(intensity: np.ndarray, alpha_boost: float = 1.0) -> bytes:
    """Convert [0..1] intensity grid to NRGBA mask where pixel luminance & alpha carry relief."""
    clamped = np.clip(intensity, 0.0, 1.0)
    lum = np.round(clamped * 255.0).astype(np.uint8)
    alpha = np.round(np.where(clamped > 0.02, np.clip(clamped * alpha_boost * 255.0, 28.0, 255.0), 0.0)).astype(np.uint8)
    rgba = np.stack((lum, lum, lum, alpha), axis=-1)
    return rgba.tobytes()


def _distance_to_binary(binary: np.ndarray, dx_m: float, dy_m: float) -> np.ndarray:
    """Deterministic Jump-Flooding O(W*H*log(max(W,H))) anisotropic Euclidean distance transform."""
    h, w = binary.shape
    seed = binary > 0.5
    if not np.any(seed):
        return np.full((h, w), 2500.0, dtype=np.float32)

    gy, gx = np.indices((h, w), dtype=np.int32)
    best_y = np.where(seed, gy, -1).astype(np.int32)
    best_x = np.where(seed, gx, -1).astype(np.int32)
    best_d2 = np.where(seed, 0.0, 1e18).astype(np.float32)
    dx2 = np.float32(dx_m * dx_m)
    dy2 = np.float32(dy_m * dy_m)

    max_dim = max(h, w)
    step = 1 << max(0, (max_dim - 1).bit_length() - 1)
    steps: list[int] = []
    while step >= 1:
        steps.append(step)
        step >>= 1
    steps.append(1)

    for st in steps:
        for oy in (-st, 0, st):
            y_dst0 = max(0, -oy)
            y_dst1 = min(h, h - oy)
            y_src0 = y_dst0 + oy
            y_src1 = y_dst1 + oy
            if y_dst0 >= y_dst1:
                continue
            for ox in (-st, 0, st):
                if oy == 0 and ox == 0:
                    continue
                x_dst0 = max(0, -ox)
                x_dst1 = min(w, w - ox)
                x_src0 = x_dst0 + ox
                x_src1 = x_dst1 + ox
                if x_dst0 >= x_dst1:
                    continue

                cy = best_y[y_src0:y_src1, x_src0:x_src1]
                cx = best_x[y_src0:y_src1, x_src0:x_src1]
                valid = cy >= 0
                if not np.any(valid):
                    continue
                dy_px = (gy[y_dst0:y_dst1, x_dst0:x_dst1] - cy).astype(np.float32)
                dx_px = (gx[y_dst0:y_dst1, x_dst0:x_dst1] - cx).astype(np.float32)
                cand_d2 = dx_px * dx_px * dx2 + dy_px * dy_px * dy2
                cur_d2 = best_d2[y_dst0:y_dst1, x_dst0:x_dst1]
                better = valid & (cand_d2 < cur_d2)
                if np.any(better):
                    cur_d2[better] = cand_d2[better]
                    best_y[y_dst0:y_dst1, x_dst0:x_dst1][better] = cy[better]
                    best_x[y_dst0:y_dst1, x_dst0:x_dst1][better] = cx[better]

    return np.sqrt(best_d2)


def compute_siting_hex_grid(
    elev: np.ndarray,
    slope_deg: np.ndarray,
    built_mask: np.ndarray,
    road_dist_m: np.ndarray,
    bounds: tuple[float, float, float, float],
    *,
    min_sep_m: float = 1100.0,
    top_k: int = 6,
) -> tuple[np.ndarray, list[dict]]:
    """Compute a deterministic 0..100 tactical siting grid and top non-overlapping sites."""
    w, s, e, n = bounds
    h, wid = elev.shape
    lat_mid = 0.5 * (s + n)
    span_x_m = max(100.0, (e - w) * 111319.49 * max(0.2, math.cos(math.radians(lat_mid))))
    span_y_m = max(100.0, (n - s) * 111132.92)
    effective_sep = min(min_sep_m, max(40.0, min(span_x_m, span_y_m) * 0.18))

    elev_norm = _normalize_mask(elev)
    slope_score = np.clip(1.0 - slope_deg / 25.0, 0.0, 1.0)
    road_score = np.exp(-np.abs(road_dist_m - 180.0) / 350.0)
    standoff_score = 1.0 - np.clip(built_mask, 0.0, 1.0)
    score_grid = np.clip(
        (0.35 * elev_norm + 0.25 * slope_score + 0.20 * road_score + 0.20 * standoff_score) * 100.0,
        0.0,
        100.0,
    ).astype(np.float32)

    hex_rows, hex_cols = 10, 10
    candidates: list[tuple[float, int, int, float, float, float, float, float]] = []
    for hr in range(1, hex_rows):
        y_frac = (hr + 0.5) / hex_rows
        row_idx = min(h - 1, max(0, int(round(y_frac * (h - 1)))))
        x_offset = 0.5 / hex_cols if (hr % 2 == 1) else 0.0
        for hc in range(1, hex_cols):
            x_frac = min(0.95, max(0.05, (hc + 0.5) / hex_cols + x_offset))
            col_idx = min(wid - 1, max(0, int(round(x_frac * (wid - 1)))))
            sc = float(score_grid[row_idx, col_idx])
            lon = w + (col_idx + 0.5) / wid * (e - w)
            lat = n - (row_idx + 0.5) / h * (n - s)
            candidates.append(
                (
                    sc,
                    hr,
                    hc,
                    lon,
                    lat,
                    float(elev[row_idx, col_idx]),
                    float(slope_deg[row_idx, col_idx]),
                    float(road_dist_m[row_idx, col_idx]),
                )
            )

    candidates.sort(key=lambda item: (-item[0], item[1], item[2]))
    chosen: list[dict] = []
    cos_lat = max(0.2, math.cos(math.radians(lat_mid)))
    for sc, hr, hc, lon, lat, el_m, sl_deg, rd_m in candidates:
        too_close = False
        for prev in chosen:
            d_m = math.hypot(
                (lon - prev["lon"]) * 111319.49 * cos_lat,
                (lat - prev["lat"]) * 111132.92,
            )
            if d_m < effective_sep:
                too_close = True
                break
        if too_close:
            continue
        reasons = []
        if el_m >= float(np.percentile(elev, 65)):
            reasons.append("Commanding terrain relief")
        if sl_deg <= 6.0:
            reasons.append("Level deployment grade")
        if 40.0 <= rd_m <= 600.0:
            reasons.append("Road access corridor")
        if not reasons:
            reasons.append("Balanced composite suitability")
        chosen.append(
            {
                "id": f"site-{hr}-{hc}",
                "lon": round(lon, 6),
                "lat": round(lat, 6),
                "score": round(sc, 1),
                "elevationM": round(el_m, 1),
                "slopeDeg": round(sl_deg, 1),
                "roadDistM": round(rd_m, 0),
                "reasons": reasons,
            }
        )
        if len(chosen) >= top_k:
            break

    return score_grid, chosen


def generate(
    package: Path,
    expected: str,
    output: Path,
    request_output: Path,
    *,
    width: int = DEFAULT_SIZE,
    height: int = DEFAULT_SIZE,
) -> dict:
    if not (16 <= width <= 1024 and 16 <= height <= 1024):
        raise ValueError("Deconstruct plate resolution must be within 16..1024")
    if output.exists() or request_output.exists():
        raise FileExistsError("Deconstruct display output or request already exists")

    library.verify(package, expected)
    with zipfile.ZipFile(package) as archive, TemporaryDirectory(prefix="emad-decon-") as scratch:
        entries = library.archive_entries(archive)
        manifest_bytes, manifest = library.archive_json(archive, entries, "manifest.json")
        manifest_sha256 = hashlib.sha256(manifest_bytes).hexdigest()
        members = manifest["members"]
        surface_members = [m for m in members if m["layer"] == "surface" and m["name"].endswith(".tif")]
        if not surface_members:
            raise ValueError("Environment package requires a surface member")

        bounds = tuple(float(v) for v in (shape(manifest["area"]).bounds if "area" in manifest else manifest["bounds"]))
        w, s, e, n = bounds
        scratch_dir = Path(scratch)

        # Extract & record every member in exact manifest order matching Go displayDependencies("deconstruct-masks-v1")
        verified_by_name: dict[str, Path] = {}
        inputs: list[dict[str, str]] = []
        for item in members:
            if item["layer"] not in _ALLOWED_DECONSTRUCT_LAYERS:
                continue
            verified_by_name[item["name"]] = extract_verified_member(archive, entries, item, scratch_dir, library)
            inputs.append({"name": item["name"], "sha256": item["sha256"]})

        def composite_raster_layer(layer_name: str, *, categorical: bool = False) -> np.ndarray | None:
            cands = [m for m in members if m["layer"] == layer_name and m["name"].endswith(".tif")]
            if not cands:
                return None
            acc = np.full((height, width), np.nan, dtype=np.float32)
            for m in cands:
                grid = _resample_band(verified_by_name[m["name"]], bounds, width, height, categorical=categorical)
                fill_mask = ~np.isfinite(acc) & np.isfinite(grid)
                acc = np.where(fill_mask, grid, acc)
            return acc

        elev = composite_raster_layer("surface")
        assert elev is not None
        elev_med = float(np.nanmedian(elev)) if np.isfinite(elev).any() else 0.0
        elev_filled = np.where(np.isfinite(elev), elev, elev_med)

        lat_mid = 0.5 * (s + n)
        dx_m = max(1.0, (e - w) / width * 111319.49 * max(0.2, math.cos(math.radians(lat_mid))))
        dy_m = max(1.0, (n - s) / height * 111132.92)
        gy, gx = np.gradient(elev_filled, dy_m, dx_m)
        slope_deg = np.degrees(np.arctan(np.hypot(gx, gy))).astype(np.float32)

        az = math.radians(315.0)
        alt = math.radians(42.0)
        slope_rad = np.arctan(np.hypot(gx, gy))
        aspect_rad = np.arctan2(gy, -gx)
        hill = math.sin(alt) * np.cos(slope_rad) + math.cos(alt) * np.sin(slope_rad) * np.cos(az - aspect_rad)
        p01 = np.clip(0.55 * _normalize_mask(elev_filled) + 0.45 * np.clip(hill, 0.0, 1.0), 0.0, 1.0)

        ground = composite_raster_layer("ground")
        if ground is not None:
            delta = elev_filled - np.where(np.isfinite(ground), ground, elev_filled)
            p02 = _normalize_mask(np.abs(delta), lo_pct=0.0, hi_pct=98.0)
        else:
            p02 = _normalize_mask(slope_deg, lo_pct=0.0, hi_pct=98.0)

        imagery = composite_raster_layer("imagery")
        if imagery is not None:
            p03 = _normalize_mask(imagery)
        else:
            p03 = np.clip(0.35 + 0.45 * p01, 0.0, 1.0)

        land_cover = composite_raster_layer("land-cover", categorical=True)
        if land_cover is not None:
            p04 = _normalize_mask(np.where(np.isfinite(land_cover), land_cover, 0.0), lo_pct=0.0, hi_pct=100.0)
        else:
            p04 = _normalize_mask(np.sin(p01 * math.pi) * 0.7 + 0.3 * _normalize_mask(slope_deg), lo_pct=0.0, hi_pct=100.0)

        radar = composite_raster_layer("radar")
        if radar is not None:
            p05 = _normalize_mask(radar)
        else:
            edges = np.hypot(np.gradient(p01, axis=1), np.gradient(p01, axis=0))
            p05 = _normalize_mask(edges, lo_pct=5.0, hi_pct=98.0)

        transform = from_bounds(w, s, e, n, width, height)

        def rasterize_gpkg(layer_name: str, burn_from_height: bool = False) -> np.ndarray:
            cands = [m for m in members if m["layer"] == layer_name and m["name"].endswith(".gpkg")]
            if not cands:
                return np.zeros((height, width), dtype=np.float32)
            shapes: list[tuple] = []
            for m in cands:
                gpath = verified_by_name[m["name"]]
                with fiona.open(gpath, driver="GPKG", layer="features") as src:
                    for feat in src:
                        if feat.geometry is None:
                            continue
                        geom = shape(feat.geometry)
                        if geom.is_empty:
                            continue
                        val = 1.0
                        if burn_from_height:
                            tags = json.loads((feat.properties or {}).get("source_tags") or "{}")
                            try:
                                h_val = float(str(tags.get("height") or "10").replace("m", "").strip())
                                val = max(0.25, min(1.0, h_val / 45.0)) if math.isfinite(h_val) else 0.45
                            except ValueError:
                                val = 0.45
                        shapes.append((geom, val))
            if not shapes:
                return np.zeros((height, width), dtype=np.float32)
            return rasterize(shapes, out_shape=(height, width), transform=transform, fill=0.0, dtype=np.float32)

        p06 = rasterize_gpkg("buildings", burn_from_height=True)
        p07 = rasterize_gpkg("roads")
        road_dist = _distance_to_binary(p07, dx_m, dy_m)
        p08 = np.clip(0.75 * p06 + 0.25 * (p07 > 0.5).astype(np.float32), 0.0, 1.0)
        p09, siting_sites = compute_siting_hex_grid(elev_filled, slope_deg, p06, road_dist, bounds)

        plate_specs = [
            ("01", "Elevation & Relief", "surface", "m", "Copernicus hillshade & height", p01, {"minM": round(float(np.min(elev_filled)), 1), "maxM": round(float(np.max(elev_filled)), 1)}),
            ("02", "Ground Delta & Slope", "ground", "deg", "Bare-earth slope & delta", p02, {"meanSlopeDeg": round(float(np.mean(slope_deg)), 2)}),
            ("03", "Optical Albedo / NDVI", "imagery", "idx", "Retained optical texture", p03, {"meanIdx": round(float(np.mean(p03)), 2)}),
            ("04", "Land Cover Strata", "land-cover", "class", "WorldCover mosaic classes", p04, {"coveragePct": round(float(np.mean(p04 > 0.05) * 100.0), 1)}),
            ("05", "SAR Backscatter Edge", "radar", "dB", "Structural edge response", p05, {"meanResp": round(float(np.mean(p05)), 2)}),
            ("06", "Built Massing", "buildings", "rel", "Height-weighted footprints", p06, {"builtPct": round(float(np.mean(p06 > 0.05) * 100.0), 1)}),
            ("07", "Mobility & Roads", "roads", "bool", "Arterial corridor network", p07, {"roadPct": round(float(np.mean(p07 > 0.05) * 100.0), 1)}),
            ("08", "Population & Assets", "assets", "rel", "Built density & road nexus", p08, {"densityMean": round(float(np.mean(p08)), 2)}),
            ("09", "Composite Siting Score", "siting", "0-100", "Hex-grid LOS, slope & standoff", p09, {"topScore": siting_sites[0]["score"] if siting_sites else 0.0}),
        ]

        plates = []
        for pid, title, layer_name, unit, subtitle, grid, stats in plate_specs:
            png_bytes = encode_rgba_png(_rgba_from_intensity(grid), width, height)
            plates.append(
                {
                    "id": pid,
                    "title": title,
                    "layer": layer_name,
                    "unit": unit,
                    "subtitle": subtitle,
                    "stats": stats,
                    "mask": base64.b64encode(png_bytes).decode("ascii"),
                }
            )

    payload = {
        "schema": "emad.display-layer.v1",
        "manifestSha256": manifest_sha256,
        "layer": "deconstruct",
        "data": {
            "bounds": list(bounds),
            "width": width,
            "height": height,
            "method": "Normalized 9-strata grayscale alpha masks with hexagonal tactical siting score; display-only.",
            "plates": plates,
            "sitingSites": siting_sites,
        },
    }
    raw_bytes = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    if len(raw_bytes) > MAX_DISPLAY_BYTES:
        raise ValueError("Deconstruct display exceeds maximum size budget")

    output.parent.mkdir(parents=True, exist_ok=True)
    request_output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("xb") as dst:
        dst.write(raw_bytes)
    sha256 = hashlib.sha256(raw_bytes).hexdigest()
    req = {
        "requestKey": f"{RECIPE}:{sha256}",
        "manifestSha256": manifest_sha256,
        "toolchainSha256": deconstruct_toolchain(),
        "recipe": RECIPE,
        "inputs": inputs,
        "sha256": sha256,
        "bytes": len(raw_bytes),
    }
    with request_output.open("x", encoding="utf-8") as dst:
        dst.write(json.dumps(req, indent=2) + "\n")
    return req


def main() -> None:
    parser = argparse.ArgumentParser(description="Build 9-plate CSS-3D Biome Deconstructor display JSON.")
    parser.add_argument("package", type=Path)
    parser.add_argument("--expected", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--request-output", type=Path, required=True)
    parser.add_argument("--width", type=int, default=DEFAULT_SIZE)
    parser.add_argument("--height", type=int, default=DEFAULT_SIZE)
    args = parser.parse_args()
    receipt = generate(args.package, args.expected, args.output, args.request_output, width=args.width, height=args.height)
    print(json.dumps(receipt, indent=2))


if __name__ == "__main__":
    main()
