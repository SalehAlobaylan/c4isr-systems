"""Unit tests for EMADEXP1 binary exposure grid and road outage graph export."""
from __future__ import annotations

import hashlib
import heapq
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import zipfile

import numpy as np
import rasterio
from rasterio.transform import from_bounds
from shapely.geometry import LineString

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from sim_core.exposure_grid import decode_exposure_grid, encode_exposure_grid_arrays
from sim_core.road_impact import RoadImpactAnalyzer, _RoadEdge
import environment_library as library
import prepare_exposure_grid


class _StubEnv:
    def __init__(self):
        self.origin = (46.70, 24.70, 600.0)
        self.bounds_wgs84 = (46.65, 24.65, 46.75, 24.75)
        self.east_min, self.east_max = -2000.0, 2000.0
        self.north_min, self.north_max = -2000.0, 2000.0
        self.up_median = 600.0

        class _Road:
            def __init__(self, sid, coords, hw="primary"):
                self.source_id = sid
                self.geometry_enu = LineString(coords)
                self.highway = hw

        # Two parallel corridors connecting west (-500, 0) to east (500, 0) so blocking top forces southern detour
        self.roads = [
            _Road("direct", [(-500, 0), (500, 0)], "motorway"),
            _Road("detour", [(-500, 0), (-500, -400), (500, -400), (500, 0)], "primary"),
        ]

    def enu_to_lonlat_fast(self, east, north):
        return 46.70 + east / 101000.0, 24.70 + north / 111000.0


def _make_surface_pkg(root: Path) -> tuple[Path, str]:
    surf = root / "surface.tif"
    bounds = (46.65, 24.65, 46.75, 24.75)
    with rasterio.open(
        surf, "w", driver="GTiff", width=16, height=16, count=1, dtype="float32",
        crs="EPSG:4326", transform=from_bounds(*bounds, 16, 16), nodata=-9999.0,
    ) as dst:
        dst.write(np.full((16, 16), 600.0, dtype=np.float32), 1)
    sha, sz = library.file_digest(surf)
    manifest = {
        "schema": "emad.environment-manifest.v1",
        "profileId": "reference-surface-v1",
        "area": {
            "type": "Polygon",
            "coordinates": [[[46.65, 24.65], [46.75, 24.65], [46.75, 24.75], [46.65, 24.75], [46.65, 24.65]]],
        },
        "members": [{"name": "surface.tif", "layer": "surface", "component": 0, "sha256": sha, "bytes": sz}],
        "inputs": [],
    }
    mraw = json.dumps(manifest, separators=(",", ":")).encode("utf-8")
    msha = hashlib.sha256(mraw).hexdigest()
    pkg = root / "pkg.zip"
    with zipfile.ZipFile(pkg, "w") as zf:
        zf.writestr("manifest.json", mraw)
        zf.write(surf, "surface.tif")
    return pkg, msha


def _graph_dijkstra(graph: dict, start_id: int, goal_id: int, severed: set[int]) -> float | None:
    adj: dict[int, list[tuple[int, float]]] = {}
    for ed in graph["edges"]:
        if ed["id"] in severed:
            continue
        adj.setdefault(ed["u"], []).append((ed["v"], ed["travelS"]))
        adj.setdefault(ed["v"], []).append((ed["u"], ed["travelS"]))
    dist = {start_id: 0.0}
    heap = [(0.0, start_id)]
    while heap:
        d, u = heapq.heappop(heap)
        if u == goal_id:
            return d
        if d > dist.get(u, float("inf")) + 1e-6:
            continue
        for nb, w in adj.get(u, []):
            nd = d + w
            if nd < dist.get(nb, float("inf")):
                dist[nb] = nd
                heapq.heappush(heap, (nd, nb))
    return None


class ExposureAndOutageTests(unittest.TestCase):
    def test_emadexp1_roundtrip_and_cli_generate(self):
        bounds = (46.65, 24.65, 46.75, 24.75)
        wp = np.arange(32 * 32, dtype=np.float32).reshape(32, 32)
        lc = np.full((32, 32), 50, dtype=np.uint8)
        br = np.full((32, 32), 180, dtype=np.uint8)
        dr = np.full((32, 32), 1200, dtype=np.uint16)
        raw = encode_exposure_grid_arrays(bounds, wp, lc, br, dr)
        dec = decode_exposure_grid(raw)
        self.assertEqual((dec["nx"], dec["ny"]), (32, 32))
        self.assertTrue(np.allclose(dec["worldPop"], wp))
        self.assertTrue(np.array_equal(dec["landCover"], lc))
        self.assertTrue(np.array_equal(dec["builtRatio"], br))
        self.assertTrue(np.array_equal(dec["debrisRisk"], dr))

        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            pkg, msha = _make_surface_pkg(root)
            out_bin = root / "exposure.bin"
            req = root / "req.json"
            with patch.object(prepare_exposure_grid.library, "verify", return_value={"status": "VERIFIED_PACKAGE"}):
                receipt = prepare_exposure_grid.generate(pkg, msha, out_bin, req, nx=16, ny=16)
            self.assertEqual(receipt["recipe"], "exposure-grid-v1")
            dec2 = decode_exposure_grid(out_bin.read_bytes())
            self.assertEqual((dec2["nx"], dec2["ny"]), (16, 16))
            self.assertEqual(dec2["flags"] & 1, 0)  # FLAG_POP omitted on synthesized proxy

    def test_exported_road_graph_matches_road_impact_dijkstra(self):
        analyzer = RoadImpactAnalyzer(_StubEnv(), snap_m=10.0)
        graph = analyzer.export_network_graph()
        self.assertGreaterEqual(len(graph["edges"]), 2)
        self.assertGreaterEqual(len(graph["pairs"]), 1)
        pair = graph["pairs"][0]
        # Map exported edge u/v back via analyzer's nodes to compare shortest paths identically
        direct_edges = {e["id"] for e in graph["edges"] if e["sourceId"] == "direct"}
        self.assertTrue(direct_edges)
        direct_py = {ed.edge_id for ed in analyzer.edges if ed.source_id == "direct"}
        start_py = next(n for n in analyzer._main_nodes if round(analyzer.nodes[n][0], 2) == graph["nodes"][pair["startNode"]]["east"] and round(analyzer.nodes[n][1], 2) == graph["nodes"][pair["startNode"]]["north"])
        goal_py = next(n for n in analyzer._main_nodes if round(analyzer.nodes[n][0], 2) == graph["nodes"][pair["goalNode"]]["east"] and round(analyzer.nodes[n][1], 2) == graph["nodes"][pair["goalNode"]]["north"])
        t_base_py = analyzer._shortest_path_s(start_py, goal_py, set())
        t_base_js = _graph_dijkstra(graph, pair["startNode"], pair["goalNode"], set())
        t_detour_py = analyzer._shortest_path_s(start_py, goal_py, direct_py)
        t_detour_js = _graph_dijkstra(graph, pair["startNode"], pair["goalNode"], direct_edges)
        self.assertAlmostEqual(t_base_py, t_base_js, delta=0.05)
        self.assertAlmostEqual(t_detour_py, t_detour_js, delta=0.05)
        self.assertGreater(t_detour_js, t_base_js)


if __name__ == "__main__":
    unittest.main()
