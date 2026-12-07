"""Unit tests for 9-plate deconstruct masks and hex siting score."""
from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path
import struct
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import zipfile

import numpy as np
import rasterio
from rasterio.transform import from_bounds

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import environment_library as library
import prepare_deconstruct_masks


def _make_surface_package(root: Path) -> tuple[Path, str]:
    surf_path = root / "surface.tif"
    bounds = (46.65, 24.65, 46.75, 24.75)
    grid = np.tile(np.linspace(550.0, 620.0, 32, dtype=np.float32), (32, 1))
    with rasterio.open(
        surf_path,
        "w",
        driver="GTiff",
        width=32,
        height=32,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_bounds(*bounds, 32, 32),
        nodata=-9999.0,
    ) as dst:
        dst.write(grid, 1)
    surf_sha, surf_bytes = library.file_digest(surf_path)
    manifest = {
        "schema": "emad.environment-manifest.v1",
        "profileId": "reference-surface-v1",
        "area": {
            "type": "Polygon",
            "coordinates": [[[46.65, 24.65], [46.75, 24.65], [46.75, 24.75], [46.65, 24.75], [46.65, 24.65]]],
        },
        "members": [{"name": "surface.tif", "layer": "surface", "component": 0, "sha256": surf_sha, "bytes": surf_bytes}],
        "inputs": [],
    }
    manifest_raw = json.dumps(manifest, separators=(",", ":")).encode("utf-8")
    manifest_sha = hashlib.sha256(manifest_raw).hexdigest()
    pkg = root / "pkg.zip"
    with zipfile.ZipFile(pkg, "w") as zf:
        zf.writestr("manifest.json", manifest_raw)
        zf.write(surf_path, "surface.tif")
    return pkg, manifest_sha


class DeconstructMasksTests(unittest.TestCase):
    def test_siting_hex_grid_is_deterministic_and_spaced(self):
        h, w = 64, 64
        elev = np.tile(np.linspace(100.0, 260.0, w, dtype=np.float32), (h, 1))
        slope = np.full((h, w), 3.0, dtype=np.float32)
        built = np.zeros((h, w), dtype=np.float32)
        built[:, :16] = 0.95
        road_dist = np.full((h, w), 190.0, dtype=np.float32)
        bounds = (46.60, 24.60, 46.70, 24.70)

        grid1, sites1 = prepare_deconstruct_masks.compute_siting_hex_grid(elev, slope, built, road_dist, bounds)
        grid2, sites2 = prepare_deconstruct_masks.compute_siting_hex_grid(elev, slope, built, road_dist, bounds)
        self.assertEqual(sites1, sites2)
        self.assertGreaterEqual(len(sites1), 3)
        self.assertLessEqual(len(sites1), 6)
        self.assertTrue(np.allclose(grid1, grid2))
        self.assertGreater(sites1[0]["lon"], 46.63)

    def test_generate_nine_plates_from_verified_package(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            pkg_path, manifest_sha = _make_surface_package(root)
            out_json = root / "deconstruct.json"
            req_json = root / "request.json"
            with patch.object(prepare_deconstruct_masks.library, "verify", return_value={"status": "VERIFIED_PACKAGE"}):
                receipt = prepare_deconstruct_masks.generate(pkg_path, manifest_sha, out_json, req_json, width=64, height=64)

            self.assertEqual(receipt["recipe"], "deconstruct-masks-v1")
            doc = json.loads(out_json.read_text(encoding="utf-8"))
            self.assertEqual(doc["schema"], "emad.display-layer.v1")
            self.assertEqual(doc["layer"], "deconstruct")
            plates = doc["data"]["plates"]
            self.assertEqual(len(plates), 9)
            for p in plates:
                raw_png = base64.b64decode(p["mask"])
                self.assertEqual(raw_png[:8], b"\x89PNG\r\n\x1a\n")
                pw, ph = struct.unpack_from(">II", raw_png, 16)
                self.assertEqual((pw, ph), (64, 64))


if __name__ == "__main__":
    unittest.main()
