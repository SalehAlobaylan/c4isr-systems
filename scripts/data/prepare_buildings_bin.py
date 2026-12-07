"""Build a batched EMADBLD1 3D buildings display binary from an environment package."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import zipfile

import fiona
import numpy as np
from pyproj import Transformer
import rasterio
from shapely.geometry import shape
import shapely

_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

import environment_library as library
from pmtiles_v3 import extract_verified_member
import prepare_display_terrain
import prepare_street_basemap as basemap_v2
from sim_core.buildings_bin import encode_buildings_bin

RECIPE = "buildings-bin-v1"
MAX_BINARY_BYTES = 32 << 20


def buildings_bin_toolchain() -> str:
    versions = {
        "environment": library.toolchain(),
        "prepare_buildings_bin": library.file_digest(Path(__file__))[0],
        "buildings_bin": library.file_digest(_REPO_ROOT / "sim_core" / "buildings_bin.py")[0],
    }
    return hashlib.sha256(library.encoded(versions)).hexdigest()


def _resolve_enu_transform(frame: dict) -> Transformer:
    controls = frame.get("controls")
    if isinstance(controls, list) and len(controls) >= 3:
        transform, _ = prepare_display_terrain.frame_transform(frame)
        return transform
    if "proj4" in frame:
        return Transformer.from_crs("EPSG:4979", frame["proj4"], always_xy=True)
    lon0, lat0, h0 = frame["origin"]
    return Transformer.from_pipeline(
        "+proj=pipeline +step +proj=unitconvert +xy_in=deg +xy_out=rad "
        "+step +proj=cart +ellps=WGS84 "
        f"+step +proj=topocentric +ellps=WGS84 +lon_0={lon0} +lat_0={lat0} +h_0={h0}"
    )


def _load_surface_sampler(
    surface_tiles: list[tuple[int, Path, dict]],
    geoid_paths: dict[int, Path],
    frame: dict,
):
    origin = frame["origin"]
    to_enu = _resolve_enu_transform(frame)

    loaded_tiles: list[dict] = []
    medians: list[float] = []
    for comp, path, item in surface_tiles:
        with rasterio.open(path) as src:
            masked = src.read(1, masked=True).astype(np.float64)
            band = np.where(
                np.ma.getmaskarray(masked),
                np.nan,
                np.asarray(masked) * float(src.scales[0]) + float(src.offsets[0]),
            )
            datum = item.get("details", {}).get("verticalDatum", "ellipsoid")
            if datum == "EGM2008":
                if comp not in geoid_paths:
                    raise ValueError("EGM2008 surface requires matching geoid member")
            med = float(np.nanmedian(band)) if np.isfinite(band).any() else float(origin[2])
            medians.append(med)
            loaded_tiles.append(
                {
                    "comp": comp,
                    "datum": datum,
                    "geoid": geoid_paths.get(comp),
                    "band": band,
                    "width": src.width,
                    "height": src.height,
                    "inv": ~src.transform,
                    "bounds": src.bounds,
                    "fallback": med,
                }
            )

    global_fallback = float(np.median(medians)) if medians else float(origin[2])

    def sample_up_points(lon_arr: np.ndarray, lat_arr: np.ndarray) -> np.ndarray:
        heights = np.full(len(lon_arr), np.nan, dtype=np.float64)
        for tile in loaded_tiles:
            missing = np.isnan(heights)
            if not np.any(missing):
                break
            b = tile["bounds"]
            in_tile = missing & (lon_arr >= b.left) & (lon_arr <= b.right) & (lat_arr >= b.bottom) & (lat_arr <= b.top)
            if not np.any(in_tile) and tile is loaded_tiles[-1]:
                in_tile = missing
            if not np.any(in_tile):
                continue
            inv = tile["inv"]
            lx = lon_arr[in_tile]
            ly = lat_arr[in_tile]
            fx = float(inv.c) + float(inv.a) * lx + float(inv.b) * ly - 0.5
            fy = float(inv.f) + float(inv.d) * lx + float(inv.e) * ly - 0.5
            cols = np.clip(np.rint(fx).astype(int), 0, tile["width"] - 1)
            rows = np.clip(np.rint(fy).astype(int), 0, tile["height"] - 1)
            sampled = tile["band"][rows, cols]
            valid = np.isfinite(sampled)
            h = np.where(valid, sampled, tile["fallback"])
            if tile["datum"] == "EGM2008" and tile["geoid"] is not None:
                h = h + prepare_display_terrain.undulation(tile["geoid"], lx, ly)
            heights[in_tile] = h

        heights = np.where(np.isfinite(heights), heights, global_fallback)
        _, _, up = to_enu.transform(lon_arr, lat_arr, heights, errcheck=True)
        return np.asarray(up, dtype=np.float64)

    return sample_up_points, to_enu


def generate(
    package: Path,
    expected: str,
    output: Path,
    request_output: Path,
    *,
    ghs_obat_path: Path | None = None,
    max_buildings: int = 50_000,
) -> dict:
    if output.exists() or request_output.exists():
        raise FileExistsError("Buildings binary or publication request already exists")

    library.verify(package, expected)
    ghs_index = basemap_v2._load_ghs_index(ghs_obat_path)

    with zipfile.ZipFile(package) as archive, TemporaryDirectory(prefix="emad-bldbin-") as scratch:
        entries = library.archive_entries(archive)
        manifest_bytes, manifest = library.archive_json(archive, entries, "manifest.json")
        manifest_sha256 = hashlib.sha256(manifest_bytes).hexdigest()
        scratch_dir = Path(scratch)

        surface_tiles: list[tuple[int, Path, dict]] = []
        geoids: dict[int, Path] = {}
        bldg_paths: list[Path] = []
        inputs: list[dict[str, str]] = []

        # Collect dependencies in exact manifest member order matching Go displayDependencies("buildings-bin-v1")
        for item in manifest["members"]:
            layer = item["layer"]
            if layer not in ("buildings", "surface", "geoid"):
                continue
            path = extract_verified_member(archive, entries, item, scratch_dir, library)
            inputs.append({"name": item["name"], "sha256": item["sha256"]})
            comp = int(item.get("component", 0))
            if layer == "surface" and item["name"].endswith(".tif"):
                surface_tiles.append((comp, path, item))
            elif layer == "geoid" and item["name"].endswith(".tif"):
                geoids[comp] = path
            elif layer == "buildings" and item["name"].endswith(".gpkg"):
                bldg_paths.append(path)

        if not surface_tiles or not bldg_paths:
            raise ValueError("Environment package requires surface and buildings members")

        sample_up_points, to_enu = _load_surface_sampler(surface_tiles, geoids, manifest["frame"])

        def to_enu_xy(coords):
            arr = np.asarray(coords, dtype=np.float64)
            e, n, _ = to_enu.transform(arr[:, 0], arr[:, 1], np.zeros(len(arr), dtype=np.float64), errcheck=True)
            out = arr.copy()
            out[:, 0] = e
            out[:, 1] = n
            return out

        raw_records: list[tuple[dict, float, float]] = []
        for gpkg_path in bldg_paths:
            with fiona.open(gpkg_path, driver="GPKG", layer="features") as src:
                for feat in src:
                    if feat.geometry is None:
                        continue
                    geom_ll = shape(feat.geometry)
                    if geom_ll.is_empty or geom_ll.geom_type not in ("Polygon", "MultiPolygon"):
                        continue
                    props = dict(feat.properties or {})
                    tags = json.loads(props.get("source_tags") or "{}")
                    attrs = basemap_v2.derive_building_attributes(tags, geom=geom_ll, ghs_index=ghs_index)
                    c_ll = geom_ll.centroid
                    geom_enu = shapely.transform(geom_ll, to_enu_xy)
                    rec = {
                        "id": str(props.get("source_id") or feat.id),
                        "geometry": geom_enu,
                        "baseUp": 0.0,
                        "heightM": attrs["height_m"],
                        "origin": {
                            "source-tag": "source-tag",
                            "levels": "derived-from-levels",
                            "ghs-obat": "derived-from-ghs-obat",
                        }.get(attrs["height_source"], "synthetic/derived"),
                        "area": float(geom_enu.area),
                    }
                    raw_records.append((rec, float(c_ll.x), float(c_ll.y)))

        if raw_records:
            lons = np.array([item[1] for item in raw_records], dtype=np.float64)
            lats = np.array([item[2] for item in raw_records], dtype=np.float64)
            ups = sample_up_points(lons, lats)
            for idx, (rec, _, _) in enumerate(raw_records):
                rec["baseUp"] = float(ups[idx])

        records = [item[0] for item in raw_records]
        blob = encode_buildings_bin(records, max_buildings=max_buildings)
        if len(blob) > MAX_BINARY_BYTES:
            raise ValueError(f"Encoded buildings binary exceeds {MAX_BINARY_BYTES} bytes ({len(blob)})")

    output.parent.mkdir(parents=True, exist_ok=True)
    request_output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("xb") as dst:
        dst.write(blob)
    sha256 = hashlib.sha256(blob).hexdigest()
    req = {
        "requestKey": f"{RECIPE}:{sha256}",
        "manifestSha256": manifest_sha256,
        "toolchainSha256": buildings_bin_toolchain(),
        "recipe": RECIPE,
        "inputs": inputs,
        "sha256": sha256,
        "bytes": len(blob),
    }
    with request_output.open("x", encoding="utf-8") as dst:
        dst.write(json.dumps(req, indent=2) + "\n")
    return req


def main() -> None:
    parser = argparse.ArgumentParser(description="Build batched EMADBLD1 binary buildings display.")
    parser.add_argument("package", type=Path)
    parser.add_argument("--expected", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--request-output", type=Path, required=True)
    parser.add_argument("--ghs-obat", type=Path, default=None)
    parser.add_argument("--max-buildings", type=int, default=50_000)
    args = parser.parse_args()
    receipt = generate(
        args.package,
        args.expected,
        args.output,
        args.request_output,
        ghs_obat_path=args.ghs_obat,
        max_buildings=args.max_buildings,
    )
    print(json.dumps(receipt, indent=2))


if __name__ == "__main__":
    main()
