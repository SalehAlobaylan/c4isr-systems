"""Unit tests for EMADBLD1 binary building packer."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import zipfile

import fiona
import numpy as np
import rasterio
from rasterio.transform import from_bounds
from shapely.geometry import MultiPolygon, Polygon, mapping

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from sim_core.buildings_bin import HEADER_STRUCT, decode_buildings_bin_header, encode_buildings_bin
import environment_library as library
import prepare_buildings_bin


def _make_sample_package(root: Path) -> tuple[Path, str]:
    surf_path = root / "surface.tif"
    bldg_path = root / "buildings.gpkg"
    bounds = (46.70, 24.70, 46.72, 24.72)
    with rasterio.open(
        surf_path,
        "w",
        driver="GTiff",
        width=16,
        height=16,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_bounds(*bounds, 16, 16),
        nodata=-9999.0,
    ) as dst:
        dst.write(np.full((16, 16), 600.0, dtype=np.float32), 1)

    poly = Polygon(
        [(46.705, 24.705), (46.710, 24.705), (46.710, 24.710), (46.705, 24.710), (46.705, 24.705)],
        [[(46.706, 24.706), (46.708, 24.706), (46.708, 24.708), (46.706, 24.708), (46.706, 24.706)]],
    )
    schema = {"geometry": "Polygon", "properties": {"source_id": "str", "source_tags": "str"}}
    with fiona.open(bldg_path, "w", driver="GPKG", layer="features", schema=schema, crs="EPSG:4326") as dst:
        dst.write({
            "geometry": mapping(poly),
            "properties": {"source_id": "b-courtyard", "source_tags": json.dumps({"height": "22m"})},
        })

    surf_sha, surf_bytes = library.file_digest(surf_path)
    bldg_sha, bldg_bytes = library.file_digest(bldg_path)
    manifest = {
        "schema": "emad.environment-manifest.v1",
        "profileId": "reference-surface-v1",
        "area": {
            "type": "Polygon",
            "coordinates": [[[46.70, 24.70], [46.72, 24.70], [46.72, 24.72], [46.70, 24.72], [46.70, 24.70]]],
        },
        "frame": {
            "origin": [46.71, 24.71, 600.0],
        },
        "members": [
            {"name": "surface.tif", "layer": "surface", "component": 0, "sha256": surf_sha, "bytes": surf_bytes},
            {"name": "buildings.gpkg", "layer": "buildings", "component": 0, "sha256": bldg_sha, "bytes": bldg_bytes},
        ],
        "inputs": [],
    }
    manifest_raw = json.dumps(manifest, separators=(",", ":")).encode("utf-8")
    manifest_sha = hashlib.sha256(manifest_raw).hexdigest()
    pkg = root / "pkg.zip"
    with zipfile.ZipFile(pkg, "w") as zf:
        zf.writestr("manifest.json", manifest_raw)
        zf.write(surf_path, "surface.tif")
        zf.write(bldg_path, "buildings.gpkg")
    return pkg, manifest_sha


class BuildingsBinTests(unittest.TestCase):
    def test_encode_preserves_courtyard_holes_and_multipolygons(self):
        holed = Polygon(
            [(0, 0), (20, 0), (20, 20), (0, 20), (0, 0)],
            [[(6, 6), (14, 6), (14, 14), (6, 14), (6, 6)]],
        )
        wing_a = Polygon([(30, 0), (40, 0), (40, 10), (30, 10), (30, 0)])
        wing_b = Polygon([(45, 0), (55, 0), (55, 10), (45, 10), (45, 0)])
        mp = MultiPolygon([wing_a, wing_b])

        blob = encode_buildings_bin([
            {"id": "skip-tiny", "geometry": wing_a, "baseUp": 0.0, "heightM": 0.0, "origin": "derived"},
            {"id": "courtyard-1", "geometry": holed, "baseUp": 100.0, "heightM": 24.0, "origin": "source-tag", "area": 336.0},
            {"id": "campus-2", "geometry": mp, "baseUp": 102.0, "heightM": 15.0, "origin": "derived-from-ghs-obat", "area": 200.0},
        ])
        hdr = decode_buildings_bin_header(blob)
        self.assertEqual(hdr["buildingCount"], 2)

        v_count = hdr["vertexCount"]
        i_count = hdr["indexCount"]
        e_count = hdr["edgeVertexCount"]
        meta_len = hdr["metaJsonLength"]
        prov_bytes = v_count + ((-v_count) & 3)

        off = HEADER_STRUCT.size
        pos = np.frombuffer(blob, dtype="<f4", count=v_count * 3, offset=off).reshape(v_count, 3)
        off += v_count * 12
        norm = np.frombuffer(blob, dtype="<f4", count=v_count * 3, offset=off).reshape(v_count, 3)
        off += v_count * 12
        attrs = np.frombuffer(blob, dtype="<f4", count=v_count * 4, offset=off).reshape(v_count, 4)
        off += v_count * 16 + prov_bytes
        idx = np.frombuffer(blob, dtype="<u4", count=i_count, offset=off)
        off += i_count * 4 + e_count * 12
        meta = json.loads(blob[off : off + meta_len].decode("utf-8"))

        self.assertEqual([m["id"] for m in meta], ["courtyard-1", "campus-2"])
        self.assertEqual([int(m["prov"]) for m in meta], [0, 2])
        self.assertEqual(set(int(v) for v in np.unique(attrs[:, 3])), {0, 1})

        roof_area = 0.0
        for k in range(0, len(idx), 3):
            a, b, c = idx[k], idx[k + 1], idx[k + 2]
            if int(attrs[a, 3]) != 0 or attrs[a, 2] >= -0.5:
                continue
            self.assertGreater(norm[a, 1], 0.99)
            v0, v1, v2 = pos[a], pos[b], pos[c]
            roof_area += 0.5 * abs((v1[0] - v0[0]) * (v2[2] - v0[2]) - (v2[0] - v0[0]) * (v1[2] - v0[2]))
        self.assertAlmostEqual(roof_area, 336.0, places=2)

    def test_generate_buildings_bin_from_package(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            pkg_path, manifest_sha = _make_sample_package(root)
            out_bin = root / "buildings.bin"
            req_json = root / "request.json"
            with patch.object(prepare_buildings_bin.library, "verify", return_value={"status": "VERIFIED_PACKAGE"}):
                receipt = prepare_buildings_bin.generate(pkg_path, manifest_sha, out_bin, req_json)
            self.assertEqual(receipt["recipe"], "buildings-bin-v1")
            self.assertEqual([i["name"] for i in receipt["inputs"]], ["surface.tif", "buildings.gpkg"])
            hdr = decode_buildings_bin_header(out_bin.read_bytes())
            self.assertEqual(hdr["buildingCount"], 1)
            self.assertGreater(hdr["vertexCount"], 0)


if __name__ == "__main__":
    unittest.main()
