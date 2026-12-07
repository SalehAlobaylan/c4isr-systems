from __future__ import annotations

import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from sim_core.http_base import REPO_ROOT, serve_shared_viewer_asset
from sim_core.hub import HubRouter, UnifiedSimHub
from sim_core.sim_assets import SimAssetCatalogStore, serve_sim_assets_route


class SimAssetsCatalogTests(unittest.TestCase):
    def test_committed_sim_asset_catalog_verifies_all_digests(self) -> None:
        store = SimAssetCatalogStore(REPO_ROOT)
        catalog = store.get_catalog()
        self.assertEqual(catalog["schema"], "emad.sim-asset-catalog.v1")
        assets = catalog["assets"]
        self.assertGreaterEqual(len(assets), 15)
        for role in (
            "ballistic_missile",
            "cruise_missile",
            "one_way_uav",
            "interceptor",
            "tier1_sam",
            "radar",
            "eo_ir",
            "civilian_airliner",
            "municipal_barrier_clean",
            "municipal_barrier_dusty",
            "traffic_cone",
            "debris_marker",
        ):
            self.assertIn(role, assets)
            entry = assets[role]
            self.assertEqual(entry["fidelity"], "visual_only")
            self.assertEqual(entry["computationalUse"], False)
            raw = store.get_asset_glb(role)
            self.assertIsNotNone(raw)
            assert raw is not None
            self.assertEqual(raw[:4], b"glTF")
            self.assertEqual(hashlib.sha256(raw).hexdigest(), entry["sha256"])

    def test_route_rejects_traversal_and_detects_tampering(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            cat_dir = root / "models" / "sim_assets"
            cat_dir.mkdir(parents=True)
            glb_bytes = b"glTF\x02\x00\x00\x00" + b"\x00" * 16
            sha = hashlib.sha256(glb_bytes).hexdigest()
            (cat_dir / "cone.glb").write_bytes(glb_bytes)
            (cat_dir / "manifest.json").write_text(
                json.dumps(
                    {
                        "schema": "emad.sim-asset-catalog.v1",
                        "assets": {
                            "cone": {"file": "cone.glb", "sha256": sha, "fidelity": "visual_only"}
                        },
                    }
                ),
                encoding="utf-8",
            )
            store = SimAssetCatalogStore(root)

            st, ctype, data = serve_sim_assets_route(store, "/api/assets/cone.glb") or (0, "", b"")
            self.assertEqual(st, 200)
            self.assertEqual(ctype, "model/gltf-binary")
            self.assertEqual(data, glb_bytes)

            # Reject path traversal and non-glb names
            bad = serve_sim_assets_route(store, "/api/assets/../../etc/passwd")
            self.assertIsNotNone(bad)
            assert bad is not None
            self.assertEqual(bad[0], 400)

            # Tamper with file bytes on disk -> 409 conflict fail-closed
            (cat_dir / "cone.glb").write_bytes(glb_bytes + b"tampered")
            store._verified_bytes.clear()
            tampered = serve_sim_assets_route(store, "/api/assets/cone.glb")
            self.assertIsNotNone(tampered)
            assert tampered is not None
            self.assertEqual(tampered[0], 409)

    def test_hub_router_exposes_assets_and_blocks_traversal_on_shared_viewer(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hub = UnifiedSimHub(repo_root=REPO_ROOT, runs_base=Path(td), worker_secret="test-sec")
            try:
                router = HubRouter(hub)
                # Requires worker secret on /api/assets/*
                st, _, _ = router.resolve("/api/assets/catalog", method="GET")
                self.assertEqual(st, 401)

                hdrs = {"X-EMAD-Worker-Secret": "test-sec"}
                st, _, body = router.resolve("/api/assets/catalog", method="GET", headers=hdrs)
                self.assertEqual(st, 200)
                doc = json.loads(body.decode("utf-8"))
                self.assertIn("municipal_barrier_clean", doc["assets"])

                # Engine-scoped /api/sim/assets/traffic_cone.glb works too
                st, ctype, glb = router.resolve("/api/sim/assets/traffic_cone.glb", method="GET", headers=hdrs)
                self.assertEqual(st, 200)
                self.assertEqual(ctype, "model/gltf-binary")
                self.assertEqual(glb[:4], b"glTF")

                # Shared viewer path traversal blocked
                forged = serve_shared_viewer_asset("/viewer/shared/../hub.py")
                self.assertIsNotNone(forged)
                assert forged is not None
                self.assertEqual(forged[0], 403)
            finally:
                hub.shutdown()


if __name__ == "__main__":
    unittest.main()
