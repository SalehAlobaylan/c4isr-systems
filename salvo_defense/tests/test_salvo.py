"""Automated unit & integration tests for EMAD Multi-Threat Salvo & Layered Defense."""
from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest

from salvo_defense.contracts import SALVO_ENGINE_VERSION, SALVO_REPLAY_SCHEMA
from salvo_defense.service import SalvoService
from salvo_defense.viewer.server import SalvoRouter


class TestSalvoDefense(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.service = SalvoService(runs_root=Path(self._tmp.name))
        self.router = SalvoRouter(self.service)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_salvo_service_router_and_wta_vs_greedy(self) -> None:
        st_h, _, raw_h = self.router.resolve("/api/health")
        self.assertEqual(st_h, 200)
        health = json.loads(raw_h)
        self.assertEqual(health["service"], "emad-salvo-defense")
        self.assertEqual(health["engineVersion"], SALVO_ENGINE_VERSION)

        st_i, _, html = self.router.resolve("/")
        self.assertEqual(st_i, 200)
        self.assertIn(b"Multi-Threat Salvo", html)

        st_js, _, _ = self.router.resolve("/app.js")
        self.assertEqual(st_js, 200)

        envs = self.service.list_environments()
        fixture = next((e for e in envs if e["id"] == "owned-fixture-v1"), None)
        self.assertIsNotNone(fixture)
        assert fixture is not None

        draft = json.loads(json.dumps(fixture["defaults"]))
        draft["raid"] = {
            "decoys": 3,
            "uavs": 4,
            "cruiseMissiles": 2,
            "ballisticMissiles": 1,
            "waves": 2,
            "ingressSectorDeg": 225.0,
            "ingressSpreadDeg": 90.0,
        }
        draft["_sync"] = True

        st_p, _, raw_p = self.router.resolve("/api/runs", method="POST", body=json.dumps(draft).encode("utf-8"))
        self.assertEqual(st_p, 202)
        job = json.loads(raw_p)
        self.assertEqual(job["status"], "completed", msg=job.get("error"))
        self.assertIsNotNone(job["comparison"])
        self.assertIsNotNone(job["resultOverlay"])

        comp = job["comparison"]["policies"]
        self.assertIn("greedy_earliest", comp)
        self.assertIn("combinatorial_wta", comp)

        # Fetch full replay and verify EMAD partition separation & zero truth leakage into observations
        st_r, _, raw_r = self.router.resolve(f"/api/runs/{job['jobId']}/replay.json")
        self.assertEqual(st_r, 200)
        replay = json.loads(raw_r)
        self.assertEqual(replay["schema"], SALVO_REPLAY_SCHEMA)

        wta_run = replay["runs"]["combinatorial_wta"]
        self.assertEqual(wta_run["truth"]["scope"], "EXERCISE_TRUTH")
        self.assertEqual(wta_run["observations"]["scope"], "EXERCISE_OBSERVATION")
        self.assertEqual(wta_run["evaluation"]["scope"], "EVALUATION")

        # Verify zero truth IDs leaked into EXERCISE_OBSERVATION track frames
        for frame in wta_run["observations"]["trackFrames"]:
            for trk in frame["tracks"]:
                self.assertTrue(str(trk["trackId"]).startswith("trk_"))
                self.assertNotIn("truthId", trk)

        # Combinatorial WTA should spend less or score higher than naive greedy baseline
        g = comp["greedy_earliest"]
        w = comp["combinatorial_wta"]
        self.assertEqual(w["airspaceViolations"], 0)
        self.assertTrue(
            w["compositeScore"] >= g["compositeScore"] - 2.0 or w["totalCostKUsd"] <= g["totalCostKUsd"],
            msg=f"Expected WTA ({w}) to outperform or undercut Greedy ({g})",
        )

        # Operator COP projection (?view=operator) must strip truth & evaluation while keeping own-force telemetry
        st_op, _, raw_op = self.router.resolve(f"/api/runs/{job['jobId']}/replay.json?view=operator")
        self.assertEqual(st_op, 200)
        op_rep = json.loads(raw_op)
        self.assertTrue(op_rep["truthRedacted"])
        self.assertEqual(op_rep["viewScope"], "EXERCISE_OBSERVATION")
        self.assertIsNone(op_rep["comparison"])
        self.assertNotIn("threats", op_rep.get("scenario", {}))
        op_wta = op_rep["runs"]["combinatorial_wta"]
        self.assertNotIn("truth", op_wta)
        self.assertIsNone(op_wta["evaluation"])
        self.assertGreater(len(op_wta["ownForceTelemetry"]["batteries"]), 0)
        for batt in op_wta["ownForceTelemetry"]["batteries"]:
            self.assertNotIn("kills", batt)

    def test_live_interactive_salvo_session(self) -> None:
        envs = self.service.list_environments()
        fixture = next((e for e in envs if e["id"] == "owned-fixture-v1"), None)
        self.assertIsNotNone(fixture)
        assert fixture is not None

        draft = json.loads(json.dumps(fixture["defaults"]))
        draft["policy"] = "combinatorial_wta"
        st_c, _, raw_c = self.router.resolve("/api/sessions", method="POST", body=json.dumps(draft).encode("utf-8"))
        self.assertEqual(st_c, 201)
        sess = json.loads(raw_c)
        sid = sess["sessionId"]
        self.assertEqual(sess["viewScope"], "EXERCISE_OBSERVATION")
        self.assertNotIn("threats", sess["observation"])

        # Enable HOLD_FIRE_ZONE and step 24 ticks (6 seconds) -> zero shots must be fired!
        st_hf, _, raw_hf = self.router.resolve(
            f"/api/sessions/{sid}/step",
            method="POST",
            body=json.dumps({"ticks": 24, "commands": [{"kind": "HOLD_FIRE_ZONE", "payload": {"enabled": True}}]}).encode("utf-8"),
        )
        self.assertEqual(st_hf, 200)
        s_hf = json.loads(raw_hf)
        self.assertTrue(s_hf["holdFire"])
        self.assertEqual(s_hf["tick"], 24)
        for b in s_hf["observation"]["batteries"]:
            self.assertEqual(b["shotsFired"], 0)
        for tr in s_hf["observation"]["tracks"]:
            self.assertTrue(str(tr["trackId"]).startswith("trk_"))
            self.assertNotIn("lethal", tr)
            self.assertNotIn("truthId", tr)

        # Clear HOLD_FIRE, toggle policy, and step forward -> defense engages
        st_clr, _, raw_clr = self.router.resolve(
            f"/api/sessions/{sid}/step",
            method="POST",
            body=json.dumps({
                "ticks": 24,
                "commands": [
                    {"kind": "CLEAR_HOLD_FIRE", "payload": {}},
                    {"kind": "SET_POLICY", "payload": {"policy": "greedy_earliest"}},
                ],
            }).encode("utf-8"),
        )
        self.assertEqual(st_clr, 200)
        s_clr = json.loads(raw_clr)
        self.assertFalse(s_clr["holdFire"])
        self.assertEqual(s_clr["policy"], "greedy_earliest")

        # Direct /commands endpoint (TOGGLE_BATTERY) & /stop
        first_batt = s_clr["observation"]["batteries"][0]["id"]
        st_cmd, _, raw_cmd = self.router.resolve(
            f"/api/sessions/{sid}/commands",
            method="POST",
            body=json.dumps({"kind": "TOGGLE_BATTERY", "payload": {"batteryId": first_batt, "enabled": False}}).encode("utf-8"),
        )
        self.assertEqual(st_cmd, 202)
        s_cmd = json.loads(raw_cmd)
        b_map = {b["id"]: b["enabled"] for b in s_cmd["observation"]["batteries"]}
        self.assertFalse(b_map[first_batt])

        st_stop, _, raw_stop = self.router.resolve(f"/api/sessions/{sid}/stop", method="POST")
        self.assertEqual(st_stop, 200)
        self.assertTrue(json.loads(raw_stop)["stopped"])

    def test_fusion_simultaneous_and_out_of_order_sensors(self) -> None:
        import numpy as np
        from sim.environment import EnvironmentModel
        from salvo_defense.fusion import MultiTrackFusionEngine, SensorDetection

        repo_root = Path(__file__).resolve().parents[2]
        env = EnvironmentModel(repo_root / "testdata" / "geospatial" / "owned-fixture-v1" / "prepared.zip")
        eng = MultiTrackFusionEngine(env, gate_m=120.0)
        g0 = env.height_at(0.0, 0.0, fallback=env.up_median)
        # First detection creates 1-hit track
        eng.ingest(1.0, [SensorDetection(sensor_id="r1", sensor_type="radar", sample_s=1.0, deliver_s=1.0, pos_enu=np.array([0.0, 0.0, g0 + 200.0]))])
        self.assertEqual(len(eng.tracks), 1)
        trk = next(iter(eng.tracks.values()))
        # Second detection at 150m (> gate_m=120m, < 1.55*120=186m) must associate via expanded 1-hit gate
        eng.ingest(2.0, [SensorDetection(sensor_id="r1", sensor_type="radar", sample_s=2.0, deliver_s=2.0, pos_enu=np.array([150.0, 0.0, g0 + 200.0]))])
        self.assertEqual(len(eng.tracks), 1)
        vx_after_two = float(trk.vel[0])
        self.assertGreater(vx_after_two, 80.0)
        self.assertLess(vx_after_two, 200.0)

        # Simultaneous detection from a second sensor (same t_s=2.0) must not explode velocity
        eng.ingest(2.0, [SensorDetection(sensor_id="eo1", sensor_type="eo_ir", sample_s=2.0, deliver_s=2.0, pos_enu=np.array([154.0, 2.0, g0 + 200.0]))])
        self.assertEqual(len(eng.tracks), 1)
        self.assertAlmostEqual(float(trk.vel[0]), vx_after_two, delta=15.0)
        self.assertAlmostEqual(trk.last_update_s, 2.0, places=3)

        # Out-of-order delayed acoustic detection (t_s=1.4 < last_update_s=2.0) must not regress last_update_s or flip velocity
        eng.ingest(1.4, [SensorDetection(sensor_id="ac1", sensor_type="acoustic", sample_s=1.4, deliver_s=2.0, pos_enu=np.array([60.0, 0.0, g0 + 200.0]))])
        self.assertAlmostEqual(trk.last_update_s, 2.0, places=3)
        self.assertGreater(float(trk.vel[0]), 60.0)

    def test_ai_policy_dict_weights_prioritize_track_and_operator_cop_launches(self) -> None:
        from sim_core.truth_filter import filter_salvo_replay

        # Start live session and switch to ai_policy (uses dict model returned by load_ai_wta_model)
        st, _, raw = self.router.resolve(
            "/api/sessions",
            method="POST",
            body=json.dumps({
                "environmentId": "owned-fixture-v1",
                "presetId": "mixed_urban_raid",
                "policy": "ai_policy",
                "seed": 42,
            }).encode("utf-8"),
        )
        self.assertEqual(st, 201)
        snap = json.loads(raw)
        sid = snap["sessionId"]

        # Step until tracks appear under ai_policy (verifies no AttributeError on dict weights)
        st_step, _, raw_step = self.router.resolve(
            f"/api/sessions/{sid}/step",
            method="POST",
            body=json.dumps({"ticks": 30}).encode("utf-8"),
        )
        self.assertEqual(st_step, 200)
        s2 = json.loads(raw_step)
        self.assertEqual(s2["policy"], "ai_policy")
        tracks = s2["observation"]["tracks"]
        self.assertGreater(len(tracks), 0)

        # Toggle PRIORITIZE_TRACK on and off
        tid = tracks[0]["trackId"]
        st_p1, _, raw_p1 = self.router.resolve(
            f"/api/sessions/{sid}/commands",
            method="POST",
            body=json.dumps({"kind": "PRIORITIZE_TRACK", "payload": {"trackId": tid}}).encode("utf-8"),
        )
        self.assertEqual(st_p1, 202)
        self.assertIn(tid, json.loads(raw_p1).get("priorityTracks", []))

        st_p2, _, raw_p2 = self.router.resolve(
            f"/api/sessions/{sid}/commands",
            method="POST",
            body=json.dumps({"kind": "PRIORITIZE_TRACK", "payload": {"trackId": tid, "enabled": False}}).encode("utf-8"),
        )
        self.assertEqual(st_p2, 202)
        self.assertNotIn(tid, json.loads(raw_p2).get("priorityTracks", []))

        self.router.resolve(f"/api/sessions/{sid}/stop", method="POST")

        # Verify Operator COP replay filter retains own-force launch events while stripping sealed truth
        sample_replay = {
            "runs": {
                "combinatorial_wta": {
                    "truthThreats": [{"id": "th-1"}],
                    "events": [
                        {"tS": 3.0, "kind": "launch", "batteryId": "bat-1", "trackId": "TRK-001", "threatId": "th-1"},
                        {"tS": 6.0, "kind": "intercept_hit", "batteryId": "bat-1", "threatId": "th-1"},
                    ],
                }
            }
        }
        filtered = filter_salvo_replay(sample_replay, view="operator")
        evs = filtered["runs"]["combinatorial_wta"]["events"]
        self.assertEqual(len(evs), 1)
        self.assertEqual(evs[0]["kind"], "launch")
        self.assertNotIn("threatId", evs[0])


if __name__ == "__main__":
    unittest.main()
