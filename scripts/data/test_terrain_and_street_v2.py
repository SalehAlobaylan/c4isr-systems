"""Unit tests for PMTiles v3 packing, Terrarium RGB-DEM generation, and street v2 enrichment."""
import gzip
import hashlib
import json
from pathlib import Path
import sqlite3
import struct
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import zipfile

import numpy as np
import rasterio
from rasterio.transform import from_bounds
from shapely.geometry import Polygon

import environment_library as library
import pmtiles_v3
import prepare_street_basemap
import prepare_terrain_tiles


class TerrainAndStreetV2Tests(unittest.TestCase):
    def test_zxy_to_tile_id_matches_pmtiles_v3_hilbert_vectors(self):
        self.assertEqual(pmtiles_v3.zxy_to_tile_id(0, 0, 0), 0)
        self.assertEqual(pmtiles_v3.zxy_to_tile_id(1, 0, 0), 1)
        self.assertEqual(pmtiles_v3.zxy_to_tile_id(1, 0, 1), 2)
        self.assertEqual(pmtiles_v3.zxy_to_tile_id(1, 1, 1), 3)
        self.assertEqual(pmtiles_v3.zxy_to_tile_id(1, 1, 0), 4)
        self.assertEqual(pmtiles_v3.zxy_to_tile_id(12, 0, 0), 5592405)

    def test_terrarium_rgb_round_trip_subcentimetre_accuracy(self):
        elev = np.array([[-42.5, 0.0], [612.345, 3141.789]], dtype=np.float32)
        rgb = np.frombuffer(prepare_terrain_tiles.encode_terrarium_rgb(elev), dtype=np.uint8).reshape(2, 2, 3)
        decoded = prepare_terrain_tiles.decode_terrarium_rgb(rgb)
        self.assertLess(float(np.max(np.abs(decoded - elev))), 0.01)

    def test_prepare_terrain_tiles_end_to_end_with_geoid(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            surf_path = root / "surface.tif"
            geoid_path = root / "geoid.tif"
            # Known flat orthometric elevation = 550.0 m + geoid undulation = -18.25 m -> 531.75 m
            with rasterio.open(
                surf_path, "w", driver="GTiff", width=32, height=32, count=1,
                dtype="float32", crs="EPSG:4326",
                transform=from_bounds(46.70, 24.70, 46.80, 24.80, 32, 32),
                nodata=-9999.0,
            ) as dst:
                dst.write(np.full((32, 32), 550.0, dtype=np.float32), 1)
            with rasterio.open(
                geoid_path, "w", driver="GTiff", width=16, height=16, count=1,
                dtype="float32", crs="EPSG:4326",
                transform=from_bounds(46.65, 24.65, 46.85, 24.85, 16, 16),
                nodata=-9999.0,
            ) as dst:
                dst.write(np.full((16, 16), -18.25, dtype=np.float32), 1)

            surf_sha, surf_bytes = library.file_digest(surf_path)
            geoid_sha, geoid_bytes = library.file_digest(geoid_path)
            manifest = {
                "schema": "emad.environment-manifest.v1",
                "profileId": "reference-surface-v1",
                "area": {
                    "type": "Polygon",
                    "coordinates": [[[46.70, 24.70], [46.80, 24.70], [46.80, 24.80], [46.70, 24.80], [46.70, 24.70]]],
                },
                "members": [
                    {"name": "surface.tif", "layer": "surface", "component": 0, "sha256": surf_sha, "bytes": surf_bytes,
                     "details": {"verticalDatum": "EGM2008"}},
                    {"name": "geoid.tif", "layer": "geoid", "component": 0, "sha256": geoid_sha, "bytes": geoid_bytes,
                     "details": {"verticalDatum": "WGS84_ELLIPSOID"}},
                ],
                "inputs": [],
            }
            manifest_raw = json.dumps(manifest, separators=(",", ":")).encode("utf-8")
            manifest_sha = hashlib.sha256(manifest_raw).hexdigest()
            pkg_path = root / "package.zip"
            with zipfile.ZipFile(pkg_path, "w") as zf:
                zf.writestr("manifest.json", manifest_raw)
                zf.write(surf_path, "surface.tif")
                zf.write(geoid_path, "geoid.tif")

            out_pmtiles = root / "terrain-dem.pmtiles"
            req_json = root / "request.json"
            with patch.object(prepare_terrain_tiles.library, "verify", return_value={"status": "VERIFIED_PACKAGE"}):
                receipt = prepare_terrain_tiles.generate(
                    pkg_path, manifest_sha, out_pmtiles, req_json, min_zoom=9, max_zoom=11
                )

            self.assertEqual(receipt["recipe"], "terrain-dem-pmtiles-v1")
            data = out_pmtiles.read_bytes()
            self.assertEqual(data[:7], b"PMTiles")
            self.assertEqual(data[7], 3)
            self.assertEqual(data[98], 1)  # compression=none
            self.assertEqual(data[99], 2)  # tileType=PNG
            self.assertEqual(data[100], 9)
            self.assertEqual(data[101], 11)
            meta_off = struct.unpack_from("<Q", data, 24)[0]
            meta_len = struct.unpack_from("<Q", data, 32)[0]
            meta = json.loads(gzip.decompress(data[meta_off : meta_off + meta_len]))
            self.assertEqual(meta["encoding"], "terrarium")

            # Verify first tile payload is a valid 256x256 PNG encoding ~531.75 m
            tile_off = struct.unpack_from("<Q", data, 56)[0]
            self.assertTrue(data[tile_off : tile_off + 8] == b"\x89PNG\r\n\x1a\n")
            from rasterio.io import MemoryFile
            # Inspect tile bytes directly via first IDAT length/end using IEND marker
            first_iend = data.index(b"IEND\xaeB`\x82", tile_off) + 8
            with MemoryFile(data[tile_off:first_iend]) as mf, mf.open() as ds:
                rgb = np.transpose(ds.read([1, 2, 3]), (1, 2, 0))
                decoded = prepare_terrain_tiles.decode_terrarium_rgb(rgb)
                self.assertAlmostEqual(float(np.median(decoded)), 531.75, delta=0.05)

    def test_derive_building_attributes_and_gpkg_enrichment(self):
        ghs_path = None
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            ghs_path = root / "ghs.geojson"
            ghs_path.write_text(
                json.dumps({
                    "type": "FeatureCollection",
                    "features": [{
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": [46.72, 24.72]},
                        "properties": {"height": 42.5},
                    }],
                }),
                encoding="utf-8",
            )
            ghs_idx = prepare_street_basemap._load_ghs_index(ghs_path)
            geom = Polygon([(46.7199, 24.7199), (46.7201, 24.7199), (46.7201, 24.7201), (46.7199, 24.7201)])

            # Priority 1: explicit height tag + min_height + commercial class
            t1 = prepare_street_basemap.derive_building_attributes(
                {"height": "54 m", "min_height": "6 m", "building": "office"}, geom=geom, ghs_index=ghs_idx
            )
            self.assertEqual(t1, {"height_m": 54.0, "height_source": "source-tag", "min_height": 6.0, "building_class": "commercial"})

            # Priority 2: building:levels * 3.3
            t2 = prepare_street_basemap.derive_building_attributes(
                {"building:levels": "5", "building": "apartments"}, geom=geom, ghs_index=ghs_idx
            )
            self.assertEqual(t2, {"height_m": 16.5, "height_source": "levels", "min_height": 0.0, "building_class": "residential"})

            # Priority 3: GHS-OBAT spatial fallback
            t3 = prepare_street_basemap.derive_building_attributes(
                {"building": "warehouse"}, geom=geom, ghs_index=ghs_idx
            )
            self.assertEqual(t3, {"height_m": 42.5, "height_source": "ghs-obat", "min_height": 0.0, "building_class": "industrial"})

            # Priority 4: default derived
            t4 = prepare_street_basemap.derive_building_attributes({"building": "yes"})
            self.assertEqual(t4, {"height_m": 10.0, "height_source": "derived", "min_height": 0.0, "building_class": "other"})

            # GPKG SQLite enrichment test
            gpkg = root / "buildings.gpkg"
            con = sqlite3.connect(str(gpkg))
            con.execute("CREATE TABLE features (source_id TEXT, source_tags TEXT, geom BLOB)")
            con.execute(
                "INSERT INTO features (source_id, source_tags, geom) VALUES (?, ?, ?)",
                ("osm-1", json.dumps({"building:levels": "4", "building": "hospital"}), None),
            )
            con.commit()
            con.close()

            updated = prepare_street_basemap.enrich_gpkg_buildings(gpkg, ghs_path)
            self.assertEqual(updated, 1)
            con = sqlite3.connect(str(gpkg))
            row = con.execute("SELECT height_m, height_source, min_height, building_class FROM features").fetchone()
            con.close()
            self.assertEqual(row, (13.2, "levels", 0.0, "public"))

    def test_street_basemap_v2_generate_with_mocked_ogr2ogr(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = {}
            for layer in ("roads", "buildings", "water"):
                p = root / f"{layer}.gpkg"
                con = sqlite3.connect(str(p))
                con.execute("CREATE TABLE features (source_id TEXT, source_tags TEXT, geom BLOB)")
                if layer == "buildings":
                    con.execute("INSERT INTO features VALUES (?, ?, ?)", ("b1", json.dumps({"height": "28 m"}), None))
                else:
                    con.execute("INSERT INTO features VALUES (?, ?, ?)", (f"{layer[0]}1", json.dumps({"name": layer}), None))
                con.commit()
                con.close()
                files[layer] = (p, hashlib.sha256(p.read_bytes()).hexdigest(), p.stat().st_size)

            manifest = {
                "name": "Owned Street Fixture",
                "inputs": [{"id": "in-osm", "representation": {"producer": "OpenStreetMap contributors"}}],
                "members": [
                    {"name": f"{layer}.gpkg", "layer": layer, "inputId": "in-osm", "sha256": files[layer][1], "bytes": files[layer][2]}
                    for layer in ("roads", "buildings", "water")
                ],
            }
            manifest_bytes = json.dumps(manifest).encode("utf-8")
            manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
            pkg = root / "pkg.zip"
            with zipfile.ZipFile(pkg, "w") as zf:
                zf.writestr("manifest.json", manifest_bytes)
                for layer in ("roads", "buildings", "water"):
                    zf.write(files[layer][0], f"{layer}.gpkg")

            sample_pmtiles = pmtiles_v3.build_pmtiles_v3(
                [(10, 640, 430, b"\x1a\x02ok")],
                {"type": "baselayer", "format": "pbf"},
                tile_type=pmtiles_v3.TILE_MVT,
                tile_compression=pmtiles_v3.COMPRESSION_GZIP,
                bounds=(46.7, 24.7, 46.8, 24.8),
                min_zoom=10,
                max_zoom=16,
            )

            cmds = []

            def fake_run(cmd, **kwargs):
                cmds.append(cmd)
                if "PMTiles" in cmd:
                    Path(cmd[-2]).write_bytes(sample_pmtiles)

            out = root / "street-v2.pmtiles"
            req = root / "street-v2.request.json"
            with patch("prepare_street_basemap.subprocess.run", side_effect=fake_run), \
                 patch("prepare_street_basemap.subprocess.check_output", return_value="GDAL 3.9.0"):
                receipt = prepare_street_basemap.generate(
                    pkg, manifest_sha, out, req, recipe="street-pmtiles-v2", min_zoom=10, max_zoom=16
                )

            self.assertEqual(receipt["recipe"], "street-pmtiles-v2")
            self.assertTrue(any("MINZOOM=10" in arg for cmd in cmds for arg in cmd))
            self.assertTrue(any("height_m" in arg for cmd in cmds for arg in cmd))


if __name__ == "__main__":
    unittest.main()
