"""Build an offline Terrarium RGB-DEM PMTiles v3 archive from a verified environment package."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory
import zipfile

import numpy as np
import rasterio
from rasterio.crs import CRS
from rasterio.transform import from_bounds
from rasterio.warp import Resampling, reproject
from shapely.geometry import shape

import environment_library as library
from pmtiles_v3 import (
    COMPRESSION_NONE,
    TILE_PNG,
    build_pmtiles_v3,
    encode_rgb_png,
    extract_verified_member,
)

RECIPE = "terrain-dem-pmtiles-v1"
TILE_PX = 256
MAX_TILES = 4096
MAX_ARCHIVE_BYTES = 32 << 20
MERCATOR_CRS = CRS.from_epsg(3857)
WEB_MERCATOR_HALF_WORLD = 20037508.342789244


def terrain_dem_toolchain() -> str:
    versions = {
        "environment": library.toolchain(),
        "prepare_terrain_tiles": library.file_digest(Path(__file__))[0],
        "pmtiles_v3": library.file_digest(Path(__file__).with_name("pmtiles_v3.py"))[0],
    }
    return hashlib.sha256(library.encoded(versions)).hexdigest()


def encode_terrarium_rgb(elev_m: np.ndarray) -> bytes:
    """Encode metres above WGS84 ellipsoid as Mapzen Terrarium 24-bit RGB bytes."""
    shifted = np.clip(np.asarray(elev_m, dtype=np.float64) + 32768.0, 0.0, 65535.996)
    r = np.floor(shifted / 256.0).astype(np.uint8)
    rem = shifted - r.astype(np.float64) * 256.0
    g = np.floor(rem).astype(np.uint8)
    b = np.clip(np.round((rem - g.astype(np.float64)) * 256.0), 0.0, 255.0).astype(np.uint8)
    return np.stack((r, g, b), axis=-1).tobytes()


def decode_terrarium_rgb(rgb: np.ndarray) -> np.ndarray:
    """Decode Terrarium uint8 RGB array (H, W, 3) back to metres."""
    arr = np.asarray(rgb, dtype=np.float64)
    return (arr[..., 0] * 256.0 + arr[..., 1] + arr[..., 2] / 256.0) - 32768.0


def _tile_bounds_3857(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    n = float(1 << z)
    span = (2.0 * WEB_MERCATOR_HALF_WORLD) / n
    minx = -WEB_MERCATOR_HALF_WORLD + x * span
    maxx = minx + span
    maxy = WEB_MERCATOR_HALF_WORLD - y * span
    miny = maxy - span
    return minx, miny, maxx, maxy


def _lonlat_to_tile(lon: float, lat: float, z: int) -> tuple[int, int]:
    lat_c = max(-85.05112878, min(85.05112878, lat))
    n = 1 << z
    xtile = int((lon + 180.0) / 360.0 * n)
    lat_rad = math.radians(lat_c)
    ytile = int((1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0 * n)
    return max(0, min(n - 1, xtile)), max(0, min(n - 1, ytile))


def _tile_range(bounds: tuple[float, float, float, float], z: int) -> tuple[int, int, int, int]:
    w, s, e, n = bounds
    x0, y1 = _lonlat_to_tile(w, s, z)
    x1, y0 = _lonlat_to_tile(e, n, z)
    return min(x0, x1), max(x0, x1), min(y0, y1), max(y0, y1)


def _bilinear_geoid(geoid_path: Path, src_raster: rasterio.DatasetReader) -> np.ndarray:
    with rasterio.open(geoid_path) as grid:
        if grid.crs is None or grid.crs.to_epsg() not in (4326, 4979) or grid.count != 1:
            raise ValueError("Expected a single-band WGS84 geoid raster")
        dst = np.full((src_raster.height, src_raster.width), np.nan, dtype=np.float32)
        reproject(
            source=rasterio.band(grid, 1),
            destination=dst,
            src_transform=grid.transform,
            src_crs=grid.crs,
            src_nodata=grid.nodata,
            dst_transform=src_raster.transform,
            dst_crs=src_raster.crs,
            dst_nodata=np.nan,
            resampling=Resampling.bilinear,
        )
        return (dst * float(grid.scales[0]) + float(grid.offsets[0])).astype(np.float32)


def generate(
    package: Path,
    expected: str,
    output: Path,
    request_output: Path,
    *,
    source_layer: str = "surface",
    min_zoom: int = 8,
    max_zoom: int = 13,
) -> dict:
    if source_layer != "surface":
        raise ValueError("terrain-dem-pmtiles-v1 requires source_layer='surface'")
    if not (0 <= min_zoom <= max_zoom <= 15):
        raise ValueError("Terrain DEM zoom range must lie within 0..15")
    if output.exists() or request_output.exists():
        raise FileExistsError("Terrain DEM output or publication request already exists")

    library.verify(package, expected)
    with zipfile.ZipFile(package) as archive, TemporaryDirectory(prefix="emad-terrain-dem-") as scratch:
        entries = library.archive_entries(archive)
        manifest_bytes, manifest = library.archive_json(archive, entries, "manifest.json")
        if hashlib.sha256(manifest_bytes).hexdigest() != expected:
            raise ValueError("Terrain package manifest changed during preparation")

        scratch_dir = Path(scratch)
        dependencies = []
        rasters: list[tuple[int, Path, dict]] = []
        geoids: dict[int, Path] = {}
        for item in manifest["members"]:
            layer = item["layer"]
            if layer not in (source_layer, "geoid"):
                continue
            target = extract_verified_member(archive, entries, item, scratch_dir, library)
            comp = int(item.get("component", 0))
            if layer == source_layer:
                rasters.append((comp, target, item))
            else:
                geoids[comp] = target
            dependencies.append({"name": item["name"], "sha256": item["sha256"]})

        if not rasters:
            raise ValueError(f"Package has no '{source_layer}' members")

        # Prepare ellipsoidal float32 source grids in EPSG:4326
        prepared_sources: list[tuple[np.ndarray, rasterio.Affine, CRS]] = []
        west, south, east, north = 180.0, 90.0, -180.0, -90.0
        for comp, rpath, item in rasters:
            with rasterio.open(rpath) as ds:
                if ds.crs is None or ds.crs.to_epsg() != 4326 or ds.count != 1:
                    raise ValueError("Terrain DEM requires single-band EPSG:4326 rasters")
                arr = ds.read(1, masked=True).astype(np.float32)
                vals = np.where(np.ma.getmaskarray(arr), np.nan, np.asarray(arr) * float(ds.scales[0]) + float(ds.offsets[0]))
                datum = item.get("details", {}).get("verticalDatum", "ellipsoid")
                if datum == "EGM2008":
                    gpath = geoids.get(comp)
                    if gpath is None:
                        raise ValueError("EGM2008 surface requires matching geoid member")
                    geoid_vals = _bilinear_geoid(gpath, ds)
                    valid_surface = np.isfinite(vals)
                    if valid_surface.any() and not np.isfinite(geoid_vals[valid_surface]).all():
                        raise ValueError("Retained geoid has missing interpolation samples")
                    vals = vals + geoid_vals
                prepared_sources.append((vals, ds.transform, ds.crs))
                b = ds.bounds
                west = min(west, float(b.left))
                south = min(south, float(b.bottom))
                east = max(east, float(b.right))
                north = max(north, float(b.top))

        if "area" in manifest:
            bounds = tuple(float(v) for v in shape(manifest["area"]).bounds)
        elif "bounds" in manifest:
            bounds = tuple(float(v) for v in manifest["bounds"])
        else:
            bounds = (west, south, east, north)

        # Cap effective max_zoom if the area would exceed MAX_TILES
        effective_max = max_zoom
        while effective_max > min_zoom:
            total = 0
            for z in range(min_zoom, effective_max + 1):
                x0, x1, y0, y1 = _tile_range(bounds, z)
                total += (x1 - x0 + 1) * (y1 - y0 + 1)
            if total <= MAX_TILES:
                break
            effective_max -= 1

        tiles: list[tuple[int, int, int, bytes]] = []
        for z in range(min_zoom, effective_max + 1):
            x0, x1, y0, y1 = _tile_range(bounds, z)
            for x in range(x0, x1 + 1):
                for y in range(y0, y1 + 1):
                    minx, miny, maxx, maxy = _tile_bounds_3857(z, x, y)
                    dst_transform = from_bounds(minx, miny, maxx, maxy, TILE_PX, TILE_PX)
                    tile_elev = np.full((TILE_PX, TILE_PX), np.nan, dtype=np.float32)
                    for src_vals, src_transform, src_crs in prepared_sources:
                        tmp = np.full((TILE_PX, TILE_PX), np.nan, dtype=np.float32)
                        reproject(
                            source=src_vals,
                            destination=tmp,
                            src_transform=src_transform,
                            src_crs=src_crs,
                            src_nodata=np.nan,
                            dst_transform=dst_transform,
                            dst_crs=MERCATOR_CRS,
                            dst_nodata=np.nan,
                            resampling=Resampling.bilinear,
                        )
                        fill_mask = ~np.isfinite(tile_elev) & np.isfinite(tmp)
                        tile_elev = np.where(fill_mask, tmp, tile_elev)
                    valid = np.isfinite(tile_elev)
                    if not valid.any():
                        continue
                    fallback = float(np.nanmedian(tile_elev))
                    filled = np.where(valid, tile_elev, fallback)
                    png = encode_rgb_png(encode_terrarium_rgb(filled), TILE_PX, TILE_PX)
                    tiles.append((z, x, y, png))
                    if len(tiles) > MAX_TILES:
                        raise ValueError("Terrain DEM tile count exceeded budget")

        metadata = {
            "name": "EMAD Terrain DEM",
            "description": f"Terrarium RGB-DEM tiles derived from retained {source_layer} grid",
            "type": "baselayer",
            "format": "png",
            "encoding": "terrarium",
            "source_layer": source_layer,
        }
        raw = build_pmtiles_v3(
            tiles,
            metadata,
            tile_type=TILE_PNG,
            tile_compression=COMPRESSION_NONE,
            bounds=bounds,
            min_zoom=min_zoom,
            max_zoom=effective_max,
        )
        if len(raw) > MAX_ARCHIVE_BYTES:
            raise ValueError("Terrain DEM archive exceeds the 32 MiB display budget")

    digest = hashlib.sha256(raw).hexdigest()
    toolchain = terrain_dem_toolchain()
    receipt = {
        "requestKey": f"{RECIPE}:{digest}",
        "manifestSha256": expected,
        "toolchainSha256": toolchain,
        "recipe": RECIPE,
        "inputs": dependencies,
        "sha256": digest,
        "bytes": len(raw),
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    request_output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("xb") as stream:
        stream.write(raw)
    with request_output.open("x", encoding="utf-8") as stream:
        json.dump(receipt, stream, indent=2)
    return {**receipt, "tiles": len(tiles), "minZoom": min_zoom, "maxZoom": effective_max, "bounds": list(bounds)}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("request", type=Path)
    parser.add_argument("--manifest-sha256", required=True)
    parser.add_argument("--source-layer", choices=("surface",), default="surface")
    parser.add_argument("--min-zoom", type=int, default=8)
    parser.add_argument("--max-zoom", type=int, default=13)
    args = parser.parse_args()
    try:
        print(
            json.dumps(
                generate(
                    args.package,
                    args.manifest_sha256,
                    args.output,
                    args.request,
                    source_layer=args.source_layer,
                    min_zoom=args.min_zoom,
                    max_zoom=args.max_zoom,
                )
            )
        )
    except (KeyError, OSError, ValueError, zipfile.BadZipFile) as exc:
        parser.exit(2, f"{exc}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
