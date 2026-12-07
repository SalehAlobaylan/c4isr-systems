"""Build a binary EMADEXP1 exposure display grid from an environment package."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import zipfile

import environment_library as library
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

from pmtiles_v3 import extract_verified_member
from sim_core.exposure_grid import (
    FLAG_BUILT_RATIO,
    FLAG_DEBRIS_RISK,
    FLAG_LAND_COVER,
    encode_exposure_grid_arrays,
)

RECIPE = "exposure-grid-v1"
DEFAULT_DIM = 128
_ALLOWED_EXPOSURE_LAYERS = frozenset(
    {"surface", "ground", "geoid", "imagery", "land-cover", "radar", "buildings", "roads", "water"}
)


def exposure_grid_toolchain() -> str:
    versions = {
        "environment": library.toolchain(),
        "prepare_exposure_grid": library.file_digest(Path(__file__))[0],
        "exposure_grid": library.file_digest(_REPO_ROOT / "sim_core" / "exposure_grid.py")[0],
    }
    return hashlib.sha256(library.encoded(versions)).hexdigest()


def generate(
    package: Path,
    expected: str,
    output: Path,
    request_output: Path,
    *,
    nx: int = DEFAULT_DIM,
    ny: int = DEFAULT_DIM,
) -> dict:
    if nx < 2 or ny < 2 or nx > 1024 or ny > 1024:
        raise ValueError("Exposure grid dimensions must be in 2..1024")
    if output.exists() or request_output.exists():
        raise FileExistsError("Exposure output or publication request already exists")

    library.verify(package, expected)
    with zipfile.ZipFile(package) as archive, TemporaryDirectory(prefix="emad-exp-") as scratch:
        entries = library.archive_entries(archive)
        manifest_bytes, manifest = library.archive_json(archive, entries, "manifest.json")
        manifest_sha256 = hashlib.sha256(manifest_bytes).hexdigest()
        members = manifest["members"]
        surface_members = [m for m in members if m["layer"] == "surface" and m["name"].endswith(".tif")]
        if not surface_members:
            raise ValueError("Environment package requires a surface member")

        bounds = tuple(float(v) for v in (shape(manifest["area"]).bounds if "area" in manifest else manifest["bounds"]))
        w, s, e, n = bounds
        transform = from_bounds(w, s, e, n, nx, ny)
        scratch_dir = Path(scratch)

        # Extract & record every member in exact manifest order matching Go displayDependencies("exposure-grid-v1")
        verified_by_name: dict[str, Path] = {}
        inputs: list[dict[str, str]] = []
        for m in members:
            if m["layer"] not in _ALLOWED_EXPOSURE_LAYERS:
                continue
            verified_by_name[m["name"]] = extract_verified_member(archive, entries, m, scratch_dir, library)
            inputs.append({"name": m["name"], "sha256": m["sha256"]})

        bldg_shapes: list[tuple] = []
        for m in members:
            if m["layer"] == "buildings" and m["name"].endswith(".gpkg"):
                with fiona.open(verified_by_name[m["name"]], driver="GPKG", layer="features") as src:
                    for feat in src:
                        if feat.geometry is not None:
                            g = shape(feat.geometry)
                            if not g.is_empty:
                                bldg_shapes.append((g, 1.0))

        built_float = (
            rasterize(bldg_shapes, out_shape=(ny, nx), transform=transform, fill=0.0, dtype=np.float32)
            if bldg_shapes
            else np.zeros((ny, nx), dtype=np.float32)
        )
        built_ratio = np.clip(np.round(built_float * 255.0), 0, 255).astype(np.uint8)

        lc_members = [m for m in members if m["layer"] == "land-cover" and m["name"].endswith(".tif")]
        if lc_members:
            lc_dst = np.full((ny, nx), 60.0, dtype=np.float32)
            for m in lc_members:
                tmp = np.full((ny, nx), np.nan, dtype=np.float32)
                with rasterio.open(verified_by_name[m["name"]]) as src:
                    reproject(
                        source=rasterio.band(src, 1),
                        destination=tmp,
                        src_transform=src.transform,
                        src_crs=src.crs,
                        src_nodata=src.nodata,
                        dst_transform=transform,
                        dst_crs=CRS.from_epsg(4326),
                        dst_nodata=np.nan,
                        resampling=Resampling.nearest,
                    )
                fill = (lc_dst == 60.0) & np.isfinite(tmp)
                lc_dst = np.where(fill, tmp, lc_dst)
            land_cover = np.clip(np.round(lc_dst), 0, 255).astype(np.uint8)
        else:
            land_cover = np.where(built_ratio > 20, 50, 60).astype(np.uint8)

        # WorldPop raster is not retained inside base manifest packages; omit FLAG_POP on synthesized proxy
        world_pop = (built_float * 14.0 + 0.25).astype("<f4")
        debris_risk = np.clip(np.round(built_float * 32000.0), 0, 65535).astype("<u2")
        blob = encode_exposure_grid_arrays(
            bounds,
            world_pop,
            land_cover,
            built_ratio,
            debris_risk,
            flags=FLAG_LAND_COVER | FLAG_BUILT_RATIO | FLAG_DEBRIS_RISK,
        )

    output.parent.mkdir(parents=True, exist_ok=True)
    request_output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("xb") as dst:
        dst.write(blob)
    sha256 = hashlib.sha256(blob).hexdigest()
    req = {
        "requestKey": f"{RECIPE}:{sha256}",
        "manifestSha256": manifest_sha256,
        "toolchainSha256": exposure_grid_toolchain(),
        "recipe": RECIPE,
        "inputs": inputs,
        "sha256": sha256,
        "bytes": len(blob),
    }
    with request_output.open("x", encoding="utf-8") as dst:
        dst.write(json.dumps(req, indent=2) + "\n")
    return req


def main() -> None:
    parser = argparse.ArgumentParser(description="Build binary EMADEXP1 exposure display grid.")
    parser.add_argument("package", type=Path)
    parser.add_argument("--expected", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--request-output", type=Path, required=True)
    parser.add_argument("--nx", type=int, default=DEFAULT_DIM)
    parser.add_argument("--ny", type=int, default=DEFAULT_DIM)
    args = parser.parse_args()
    print(json.dumps(generate(args.package, args.expected, args.output, args.request_output, nx=args.nx, ny=args.ny), indent=2))


if __name__ == "__main__":
    main()
