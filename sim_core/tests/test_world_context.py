"""Unit & integration tests for EMAD World-Context & LVC Bridge (emad.world-context.v1)."""
from __future__ import annotations

import json
import math
from pathlib import Path
import tempfile
import unittest

import numpy as np

from salvo_defense.service import SalvoService
from salvo_defense.viewer.server import SalvoRouter
from sensor_coverage.contracts import SensorSpec
from sensor_coverage.grid import AnalysisGrid, ObstructionGrid
from sensor_coverage.viewshed import floor_agl_map
from sim_core.atmosphere import AtmosphereModel
from sim_core.environment import EnvironmentModel
from sim_core.hub import HubRouter, UnifiedSimHub
from sim_core.obscuration import azimuth_smoke_range_scale, ray_smoke_transmittance
from sim_core.registry import discover_biomes
from sim_core.road_impact import RoadImpactAnalyzer
from sim_core.traffic import (
    CivilianTrack,
    check_traffic_deconfliction,
    tracks_from_world_context,
    upsert_live_tracks,
)
from sim_core.truth_filter import filter_salvo_replay
from sim_core.world_context import (
    HAZARD_FLOOD,
    HAZARD_SMOKE_PLUME,
    MODE_FROZEN,
    MODE_HISTORICAL,
    MODE_LIVE_LVC,
    ORIGIN_DERIVED,
    ORIGIN_OBSERVED,
    WorldContextBundle,
    WorldHazardZone,
    metar_wind_to_enu,
)

REPO_ROOT = Path(__file__).resolve().parents[2]


def _sample_world_payload(env: EnvironmentModel) -> dict:
    west, south, east, north = env.bounds_wgs84
    c_lon = 0.5 * (west + east)
    c_lat = 0.5 * (south + north)
    return {
        "schema": "emad.world-context.v1",
        "snapshotId": "snap-test-001",
        "mode": MODE_HISTORICAL,
        "temporalLens": "known_at",
        "environmentId": "owned-fixture-v1",
        "capturedAt": "2026-11-28T10:00:00Z",
        "windowFrom": "2026-11-28T09:50:00Z",
        "windowTo": "2026-11-28T10:00:00Z",
        "blendSyntheticFallback": False,
        "enableTraffic": True,
        "enableWeather": True,
        "enableHazards": True,
        "traffic": [
            {
                "id": "ext-air-sva101",
                "callsign": "SVA101",
                "kind": "civilian_airliner",
                "epistemicOrigin": ORIGIN_OBSERVED,
                "identityClaim": "7100a1",
                "sourceId": "opensky-live",
                "attribution": "OpenSky Network",
                "iffCooperative": True,
                "squawk": "2410",
                "lon": c_lon - 0.015,
                "lat": c_lat,
                "altM": float(env.up_median) + 900.0,
                "speedMps": 140.0,
                "headingDeg": 90.0,
                "samples": [
                    {"tS": 0.0, "lon": c_lon - 0.015, "lat": c_lat, "altM": float(env.up_median) + 900.0, "speedMps": 140.0, "headingDeg": 90.0},
                    {"tS": 20.0, "lon": c_lon, "lat": c_lat + 0.004, "altM": float(env.up_median) + 950.0, "speedMps": 140.0, "headingDeg": 75.0},
                    {"tS": 40.0, "lon": c_lon + 0.015, "lat": c_lat + 0.008, "altM": float(env.up_median) + 1000.0, "speedMps": 140.0, "headingDeg": 75.0},
                ],
                "gaps": [{"fromS": 10.0, "toS": 25.0, "reason": "adsb_report_gap"}],
            },
            {
                "id": "ext-sea-mmsi403",
                "callsign": "MV ARABIA",
                "kind": "commercial_vessel",
                "epistemicOrigin": ORIGIN_OBSERVED,
                "identityClaim": "403123456",
                "sourceId": "aisstream-live",
                "iffCooperative": True,
                "lon": c_lon + 0.008,
                "lat": c_lat - 0.008,
                "altM": float(env.up_median),
                "speedMps": 7.5,
                "headingDeg": 0.0,
            },
        ],
        "weather": {
            "epistemicOrigin": ORIGIN_OBSERVED,
            "stations": [
                {
                    "stationId": "OERK",
                    "lon": c_lon,
                    "lat": c_lat,
                    "temperatureC": 38.0,
                    "altimeterHPa": 1008.0,
                    "windDirDeg": 270.0,  # Blowing FROM West -> +East vector
                    "windSpeedMps": 12.0,
                    "windGustMps": 18.0,
                    "visibilityKm": 4.2,
                    "observedAt": "2026-11-28T09:55:00Z",
                }
            ],
        },
        "hazards": [
            {
                "id": "firms-smoke-1",
                "kind": HAZARD_SMOKE_PLUME,
                "title": "Industrial Thermal Plume",
                "lon": c_lon + 0.004,
                "lat": c_lat,
                "radiusM": 420.0,
                "plumeTopAglM": 700.0,
                "extinctionBetaKmInv": 4.5,
                "roadPassable": True,
                "roadSpeedScale": 1.0,
                "epistemicOrigin": ORIGIN_OBSERVED,
                "sourceId": "nasa-firms",
            },
            {
                "id": "eonet-flood-1",
                "kind": HAZARD_FLOOD,
                "title": "Wadi Flash Flood Closure",
                "lon": c_lon,
                "lat": c_lat,
                "radiusM": 550.0,
                "plumeTopAglM": 0.0,
                "extinctionBetaKmInv": 0.0,
                "roadPassable": False,
                "roadSpeedScale": 0.0,
                "epistemicOrigin": ORIGIN_OBSERVED,
                "sourceId": "nasa-eonet",
            },
        ],
    }


class TestWorldContextBridge(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        fixture = next(b for b in discover_biomes(REPO_ROOT) if b.id == "owned-fixture-v1")
        cls.env = EnvironmentModel(fixture.package_path, expected_manifest_sha256=fixture.expected_manifest_sha256)

    def test_metar_wind_convention_and_bundle_projection(self) -> None:
        # Meteorological 270 deg (FROM West) blows toward +East (ve > 0, vn ~ 0)
        ve, vn = metar_wind_to_enu(270.0, 10.0)
        self.assertAlmostEqual(ve, 10.0, places=3)
        self.assertAlmostEqual(vn, 0.0, places=3)

        # Meteorological 0 deg (FROM North) blows toward South (ve ~ 0, vn < 0)
        ve_n, vn_n = metar_wind_to_enu(0.0, 8.0)
        self.assertAlmostEqual(ve_n, 0.0, places=3)
        self.assertAlmostEqual(vn_n, -8.0, places=3)

        payload = _sample_world_payload(self.env)
        b1 = WorldContextBundle.from_payload(payload, self.env, environment_id="owned-fixture-v1")
        b2 = WorldContextBundle.from_payload(payload, self.env, environment_id="owned-fixture-v1")
        self.assertEqual(b1.context_sha256, b2.context_sha256)
        self.assertEqual(len(b1.context_sha256), 64)
        self.assertEqual(len(b1.traffic), 2)
        self.assertEqual(len(b1.smoke_plumes()), 1)
        self.assertEqual(len(b1.road_hazards()), 1)
        self.assertIsNotNone(b1.weather)
        self.assertAlmostEqual(b1.weather.wind_enu_mps[0], 12.0, delta=0.2)
        self.assertAlmostEqual(b1.weather.visibility_km or 0.0, 4.2, places=2)

        prov = b1.provenance_summary(atmosphere_origin="derived/metar+era5-blended")
        self.assertEqual(prov["trafficObservedCount"], 2)
        self.assertEqual(prov["weatherOrigin"], ORIGIN_DERIVED)
        self.assertEqual(prov["smokePlumeCount"], 1)
        self.assertEqual(prov["roadHazardCount"], 1)
        badges = {item["layer"]: item["badge"] for item in prov["badges"]}
        self.assertEqual(badges["traffic"], "OBSERVED")
        self.assertEqual(badges["weather"], "DERIVED")
        self.assertEqual(badges["hazards"], "OBSERVED")

        gj = b1.to_geojson()
        kinds = {f["properties"]["simKind"] for f in gj["features"]}
        self.assertTrue(
            {"world-aircraft", "world-vessel", "world-weather-station", "world-smoke-plume", "world-hazard"}.issubset(kinds)
        )

    def test_traffic_waypoints_gap_iff_dropout_and_deconfliction(self) -> None:
        bundle = WorldContextBundle.from_payload(_sample_world_payload(self.env), self.env, environment_id="owned-fixture-v1")
        tracks, obs_n, syn_n = tracks_from_world_context(self.env, bundle, duration_s=60.0)
        self.assertEqual(obs_n, 2)
        self.assertEqual(syn_n, 0)
        air = next(t for t in tracks if t.id == "ext-air-sva101")
        sea = next(t for t in tracks if t.id == "ext-sea-mmsi403")

        # Multi-waypoint interpolation hits waypoint #2 at t=20s
        p0 = air.position_at(0.0)
        p20 = air.position_at(20.0)
        p40 = air.position_at(40.0)
        self.assertGreater(p20[0], p0[0])
        self.assertGreater(p40[0], p20[0])

        # Reception gap [10, 25]: cooperative IFF drops & dead-reckoning uncertainty grows
        self.assertTrue(air.iff_cooperative_at(5.0))
        self.assertFalse(air.iff_cooperative_at(18.0))
        self.assertTrue(air.iff_cooperative_at(30.0))
        self.assertEqual(air.gap_uncertainty_m(5.0), 0.0)
        unc_20 = air.gap_uncertainty_m(20.0)
        self.assertGreater(unc_20, 300.0)

        # Point 1,650 m away horizontally is outside nominal 1,500 m cylinder when clear,
        # but triggers HOLD_FIRE when gap uncertainty expands the safety cylinder!
        offset_pt_clear = air.position_at(5.0) + np.array([1650.0, 0.0, 0.0])
        chk_clear = check_traffic_deconfliction([air], offset_pt_clear, 5.0)
        self.assertTrue(chk_clear["safe"])

        offset_pt_gap = air.position_at(20.0) + np.array([1650.0, 0.0, 0.0])
        chk_gap = check_traffic_deconfliction([air], offset_pt_gap, 20.0)
        self.assertFalse(chk_gap["safe"])
        self.assertEqual(chk_gap["warningLevel"], "HOLD_FIRE")
        self.assertTrue(chk_gap["inReceptionGap"])

        # Coastal vessel proximity check
        vessel_pt = sea.position_at(10.0) + np.array([120.0, 0.0, 10.0])
        chk_sea = check_traffic_deconfliction([sea], vessel_pt, 10.0)
        self.assertFalse(chk_sea["safe"])
        self.assertEqual(chk_sea["closestKind"], "commercial_vessel")

        # Live upsert replaces observed tracks from a fresh WorldContextBundle at t_s=15.0
        updated_payload = _sample_world_payload(self.env)
        updated_payload["traffic"][0]["callsign"] = "SVA101-LIVE"
        updated_bundle = WorldContextBundle.from_payload(updated_payload, self.env, environment_id="owned-fixture-v1")
        merged = upsert_live_tracks(tracks, updated_bundle, t_s=15.0)
        self.assertEqual(len(merged), 2)
        self.assertEqual(next(t for t in merged if t.id == "ext-air-sva101").callsign, "SVA101-LIVE")

    def test_atmosphere_metar_era5_vertical_blending(self) -> None:
        bundle = WorldContextBundle.from_payload(_sample_world_payload(self.env), self.env, environment_id="owned-fixture-v1")
        base_atm = AtmosphereModel.load(self.env)
        blended = AtmosphereModel.from_world_context(self.env, bundle)
        meta = blended.metadata()
        self.assertEqual(meta["derivedOrigin"], "derived/metar+era5-blended")
        self.assertAlmostEqual(blended.effective_visibility_km(10.0), 4.2, places=2)
        self.assertGreater(blended.gust_sigma_mps(1.5), 4.0)

        g_med = float(self.env.up_median)
        # At standard ICAO METAR anemometer mast (z_agl = 10 m), wind matches METAR (+12 m/s East)
        we_s, wn_s, _, _, _ = blended.sample(
            np.array([0.0]), np.array([0.0]), np.array([g_med + 10.0]), ground_up_m=np.array([g_med])
        )
        self.assertAlmostEqual(float(we_s[0]), 12.0, delta=0.35)
        self.assertAlmostEqual(float(wn_s[0]), 0.0, delta=0.35)

        # High altitude (z_agl = 2600 m), weight exp(-2600/450) ~ 0.003 -> relaxes back to ERA5 baseline
        we_hb, wn_hb, _, _, _ = base_atm.sample(
            np.array([0.0]), np.array([0.0]), np.array([g_med + 2600.0]), ground_up_m=np.array([g_med])
        )
        we_hm, wn_hm, _, _, _ = blended.sample(
            np.array([0.0]), np.array([0.0]), np.array([g_med + 2600.0]), ground_up_m=np.array([g_med])
        )
        self.assertAlmostEqual(float(we_hm[0]), float(we_hb[0]), delta=0.25)
        self.assertAlmostEqual(float(wn_hm[0]), float(wn_hb[0]), delta=0.25)

    def test_firms_smoke_plume_attenuates_eoir_only_not_rf(self) -> None:
        west, south, east, north = self.env.bounds_wgs84
        c_lon = 0.5 * (west + east)
        c_lat = 0.5 * (south + north)
        plume = WorldHazardZone(
            id="plume-east",
            kind=HAZARD_SMOKE_PLUME,
            title="Test Plume",
            lon=c_lon,
            lat=c_lat,
            radius_m=220.0,
            center_enu=[500.0, 0.0, float(self.env.up_median)],
            plume_top_agl_m=600.0,
            extinction_beta_km_inv=5.0,
        )
        # Ray through plume center loses optical transmittance sharply
        tau_hit = float(
            ray_smoke_transmittance(
                np.array([0.0, 0.0, float(self.env.up_median) + 40.0]),
                np.array([1000.0, 0.0, float(self.env.up_median) + 80.0]),
                [plume],
            )[0]
        )
        # Ray heading North misses plume completely
        tau_clear = float(
            ray_smoke_transmittance(
                np.array([0.0, 0.0, float(self.env.up_median) + 40.0]),
                np.array([0.0, 1000.0, float(self.env.up_median) + 80.0]),
                [plume],
            )[0]
        )
        self.assertLess(tau_hit, 0.25)
        self.assertAlmostEqual(tau_clear, 1.0, places=5)

        az = np.array([math.pi / 2.0, 0.0], dtype=np.float32)  # 90 deg = East, 0 deg = North
        scales = azimuth_smoke_range_scale(0.0, 0.0, float(self.env.up_median) + 40.0, az, 1500.0, [plume])
        self.assertLess(float(scales[0]), 0.7)
        self.assertAlmostEqual(float(scales[1]), 1.0, places=4)

        # Verify viewshed engine degrades EO/IR behind smoke plume while RF radar is unaffected
        obs = ObstructionGrid(self.env, cell_m=24.0)
        grid = AnalysisGrid.build(obs, cell_m=40.0)
        cx = 0.5 * (self.env.east_min + self.env.east_max)
        cy = 0.5 * (self.env.north_min + self.env.north_max)
        plume_local = WorldHazardZone(
            id="plume-local",
            kind=HAZARD_SMOKE_PLUME,
            title="Local Smoke",
            lon=c_lon,
            lat=c_lat,
            radius_m=300.0,
            center_enu=[cx + 350.0, cy, float(self.env.up_median)],
            plume_top_agl_m=700.0,
            extinction_beta_km_inv=5.5,
        )
        eo_spec = SensorSpec(
            id="eo-1",
            label="EO",
            type="eo_ir",
            east=cx,
            north=cy,
            mast_agl_m=20.0,
            max_range_m=3500.0,
            min_elevation_deg=-2.0,
            clutter_floor_agl_m=10.0,
        )
        rad_spec = SensorSpec(
            id="rad-1",
            label="Radar",
            type="radar",
            east=cx,
            north=cy,
            mast_agl_m=20.0,
            max_range_m=3500.0,
            min_elevation_deg=-2.0,
            clutter_floor_agl_m=10.0,
        )

        eo_clear = floor_agl_map(obs, grid, eo_spec, 3500.0, smoke_plumes=[])
        eo_smoke = floor_agl_map(obs, grid, eo_spec, 3500.0, smoke_plumes=[plume_local])
        rad_clear = floor_agl_map(obs, grid, rad_spec, 3500.0, smoke_plumes=[])
        rad_smoke = floor_agl_map(obs, grid, rad_spec, 3500.0, smoke_plumes=[plume_local])

        # EO/IR loses cells behind the plume; RF radar floor is bit-identical
        self.assertGreater(int(np.sum(eo_smoke > eo_clear)), 0)
        self.assertTrue(np.array_equal(rad_clear, rad_smoke))

    def test_road_impact_compound_pre_existing_flood_hazards(self) -> None:
        analyzer = RoadImpactAnalyzer(self.env)
        if not analyzer.edges:
            self.skipTest("fixture has no road segments")
        west, south, east, north = self.env.bounds_wgs84
        mid_edge = analyzer.edges[len(analyzer.edges) // 2]
        cx = 0.5 * (mid_edge.p0[0] + mid_edge.p1[0])
        cy = 0.5 * (mid_edge.p0[1] + mid_edge.p1[1])
        flood = WorldHazardZone(
            id="flood-mid",
            kind=HAZARD_FLOOD,
            title="Flash Flood",
            lon=0.5 * (west + east),
            lat=0.5 * (south + north),
            radius_m=350.0,
            center_enu=[cx, cy, float(self.env.up_median)],
            road_passable=False,
            road_speed_scale=0.0,
        )
        empty = np.zeros(0, dtype=np.float64)
        res_clean = analyzer.evaluate_debris_impact(empty, empty, world_hazards=[])
        res_flood = analyzer.evaluate_debris_impact(empty, empty, world_hazards=[flood])
        self.assertEqual(res_clean["hazardBlockedRoadKm"], 0.0)
        self.assertGreater(res_flood["hazardBlockedRoadKm"], 0.0)
        self.assertIn("Flash Flood", res_flood["activeHazardTitles"])
        self.assertGreaterEqual(res_flood["compoundDetourDelayS"], res_clean["emergencyDetourDelayS"])

    def test_salvo_live_session_sync_world_context_and_truth_filter(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            svc = SalvoService(runs_root=Path(tmp))
            router = SalvoRouter(svc)
            envs = svc.list_environments()
            fixture = next(e for e in envs if e["id"] == "owned-fixture-v1")
            draft = json.loads(json.dumps(fixture["defaults"]))
            draft["policy"] = "combinatorial_wta"
            draft["worldContext"] = {"mode": MODE_LIVE_LVC}

            st_c, _, raw_c = router.resolve("/api/sessions", method="POST", body=json.dumps(draft).encode("utf-8"))
            self.assertEqual(st_c, 201)
            created = json.loads(raw_c)
            sid = created["sessionId"]
            init_ledger = created["worldLedgerCount"]
            self.assertGreaterEqual(init_ledger, 1)

            # Inject a live world delta with an observed aircraft in a reception gap + a smoke plume
            delta = _sample_world_payload(self.env)
            delta["mode"] = MODE_LIVE_LVC
            delta["traffic"][0]["gaps"] = [{"fromS": 0.0, "toS": 25.0, "reason": "adsb_blackout"}]
            st_step, _, raw_step = router.resolve(
                f"/api/sessions/{sid}/step",
                method="POST",
                body=json.dumps({
                    "ticks": 4,
                    "commands": [{"kind": "SYNC_WORLD_CONTEXT", "payload": {"worldContextBundle": delta}}],
                }).encode("utf-8"),
            )
            self.assertEqual(st_step, 200)
            state = json.loads(raw_step)
            self.assertEqual(state["worldLedgerCount"], init_ledger + 1)
            obs = state["observation"]
            live_air = next((c for c in obs["civilianTraffic"] if c["id"] == "ext-air-sva101"), None)
            self.assertIsNotNone(live_air)
            self.assertTrue(live_air["inGap"])
            self.assertEqual(len(obs["hazards"]), 2)
            self.assertTrue(any(e.get("kind") == "world_context_sync" for e in obs["recentEvents"]))
            router.resolve(f"/api/sessions/{sid}/stop", method="POST")

        # Verify truth filter keeps world_context_sync in EXERCISE_OBSERVATION while redacting truth
        filtered = filter_salvo_replay(
            {
                "scenario": {"threats": [{"id": "t1"}]},
                "runs": {
                    "combinatorial_wta": {
                        "truth": {"threats": []},
                        "evaluation": {"score": 90},
                        "observations": {"trackFrames": []},
                        "events": [
                            {"tS": 1.0, "kind": "world_context_sync", "observedTracks": 2},
                            {"tS": 2.0, "kind": "leaker_impact", "threatId": "t1"},
                        ],
                    }
                },
            },
            view="operator",
        )
        ev_kinds = [e["kind"] for e in filtered["runs"]["combinatorial_wta"]["events"]]
        self.assertEqual(ev_kinds, ["world_context_sync"])
        self.assertNotIn("truth", filtered["runs"]["combinatorial_wta"])

    def test_hub_world_context_preview_and_sim_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            hub = UnifiedSimHub(repo_root=REPO_ROOT, runs_base=Path(tmp))
            try:
                router = HubRouter(hub)
                st, _, raw = router.resolve(
                    "/api/world-context/preview",
                    method="POST",
                    body=json.dumps({"environmentId": "owned-fixture-v1", "mode": MODE_FROZEN}).encode("utf-8"),
                )
                self.assertEqual(st, 200)
                doc = json.loads(raw)
                self.assertIn("provenance", doc)
                self.assertIn("overlay", doc)
                self.assertFalse(doc["gatewayConnected"])

                st_l, _, raw_l = router.resolve("/api/world-context/snapshots", method="GET")
                self.assertEqual(st_l, 200)
                self.assertEqual(json.loads(raw_l)["snapshots"], [])

                # Run Intercept sim with injected worldContextBundle and verify worldContext in replay
                body_sim = {
                    "environmentId": "owned-fixture-v1",
                    "mode": "earliest",
                    "_sync": True,
                    "worldContextBundle": _sample_world_payload(self.env),
                }
                st_r, _, r_raw = router.resolve("/api/sim/runs", method="POST", body=json.dumps(body_sim).encode("utf-8"))
                self.assertEqual(st_r, 202)
                job = json.loads(r_raw)
                self.assertEqual(job["status"], "completed")
                st_rep, _, rep_raw = router.resolve(f"/api/sim/runs/{job['jobId']}/replay.json?view=debrief")
                self.assertEqual(st_rep, 200)
                rep = json.loads(rep_raw)
                self.assertIn("worldContext", rep)
                self.assertEqual(rep["worldContext"]["provenance"]["trafficObservedCount"], 2)
                self.assertEqual(rep["atmosphere"]["derivedOrigin"], "derived/metar+era5-blended")

                # Verify interactive coverage LOS profile respects inline FIRMS smoke plumes for EO/IR only
                cx = 0.5 * (self.env.east_min + self.env.east_max)
                cy = 0.5 * (self.env.north_min + self.env.north_max)
                west, south, east, north = self.env.bounds_wgs84
                plume_doc = {
                    "id": "smoke-los-1",
                    "kind": HAZARD_SMOKE_PLUME,
                    "title": "LOS Test Plume",
                    "lon": 0.5 * (west + east),
                    "lat": 0.5 * (south + north),
                    "centerEnu": [cx + 350.0, cy, float(self.env.up_median)],
                    "radiusM": 300.0,
                    "plumeTopAglM": 700.0,
                    "extinctionBetaKmInv": 5.5,
                }
                los_req = {
                    "environmentId": "owned-fixture-v1",
                    "targetEast": cx + 1800.0,
                    "targetNorth": cy,
                    "targetAglM": 80.0,
                    "visibilityKm": 10.0,
                    "hazards": [plume_doc],
                    "sensors": [
                        {"id": "eo-1", "label": "EO", "type": "eo_ir", "enu": [cx, cy, float(self.env.up_median) + 20.0], "maxRangeM": 2600.0},
                        {"id": "rad-1", "label": "Radar", "type": "radar", "enu": [cx, cy, float(self.env.up_median) + 20.0], "maxRangeM": 2600.0},
                    ],
                }
                st_los, _, los_raw = router.resolve(
                    "/api/coverage/los-profile",
                    method="POST",
                    body=json.dumps(los_req).encode("utf-8"),
                )
                self.assertEqual(st_los, 200)
                los_rays = {r["sensorId"]: r for r in json.loads(los_raw)["rays"]}
                self.assertEqual(los_rays["eo-1"]["status"], "smoke_obscured")
                self.assertNotEqual(los_rays["rad-1"]["status"], "smoke_obscured")
            finally:
                hub.shutdown()


if __name__ == "__main__":
    unittest.main()
