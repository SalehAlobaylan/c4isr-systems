"""Unit tests for Wave 3: Swath Predictor, Maritime SAR/AIS MDA, Dark STS, Oil-Slick Drift & GNSS EW Fusion."""
import unittest
from datetime import datetime, timedelta, timezone

from gnss_ew_fusion import (
    detect_ais_kinematic_spoofing,
    fuse_gnss_degradation_cells,
    localize_surface_emitter_centroid,
)
from maritime_sar_mda import (
    AISPassContact,
    SARDetection,
    compute_sar_azimuth_shift_m,
    detect_dark_sts_pairs,
    match_sar_and_ais_at_pass,
    project_oil_slick_drift,
)
from swath_overpass_predictor import predict_swath_passes


class Wave3MaritimeAndEWTests(unittest.TestCase):
    def test_off_nadir_sentinel1c_swath_arms_ais_watchbox(self):
        # Descending Sentinel-1C heading ~192° (south-southwest), right-looking looks WEST (~282°).
        # Subpoint at 54.0°E, 27.0°N -> right-looking swath (350–650 km west) covers Jubail (~49.8°E, 27.0°N)!
        t0 = datetime(2026, 12, 21, 2, 30, 0, tzinfo=timezone.utc)
        samples = [
            {"at": (t0 + timedelta(seconds=i * 15)).isoformat(), "lat": 28.0 - i * 0.4, "lon": 54.0 - i * 0.08, "heading_deg": 192.0}
            for i in range(8)
        ]
        passes = predict_swath_passes("sentinel-1c", samples, target_lat=26.9, target_lon=49.8)
        self.assertEqual(len(passes), 1)
        self.assertEqual(passes[0]["sensor"], "sentinel-1c")
        self.assertEqual(passes[0]["lookSide"], "right")

    def test_doppler_azimuth_shift_matching_and_honest_ais_gap_gate(self):
        # Tanker moving at 8 m/s cross-track experiences ~500m azimuth shift in Sentinel-1 SAR
        dn, de = compute_sar_azimuth_shift_m(8.0, 282.0, sat_heading_deg=192.0, look_side="right")
        self.assertGreater(abs(dn) + abs(de), 350.0)

        ais = [AISPassContact("403111222", 26.9000, 49.8000, speed_mps=8.0, course_deg=282.0, length_m=250.0)]
        # SAR observes the tanker at its azimuth-shifted coordinates, PLUS a second dark vessel, PLUS a rig, PLUS an intertidal sandbar
        shifted_lat = 26.9000 + dn / 111132.0
        shifted_lon = 49.8000 + de / (111320.0 * 0.8918)
        dets = [
            SARDetection("sar-1", shifted_lat, shifted_lon, length_m=245.0, gebco_elevation_m=-25.0),
            SARDetection("sar-dark", 26.9500, 49.8500, length_m=180.0, gebco_elevation_m=-22.0),
            SARDetection("sar-rig", 27.0000, 49.9000, length_m=60.0, gebco_elevation_m=-30.0, prior_pass_hits=5, firms_flare_nearby=True),
            SARDetection("sar-mudflat", 26.8000, 49.6500, length_m=40.0, gebco_elevation_m=-0.5),
        ]

        res_complete = match_sar_and_ais_at_pass(dets, ais, ais_coverage_state="complete")
        self.assertEqual(len(res_complete["matched"]), 1)
        self.assertEqual(res_complete["matched"][0]["mmsi"], "403111222")
        self.assertLess(res_complete["matched"][0]["residualDistanceM"], 50.0)
        self.assertEqual(res_complete["unmatchedSar"][0]["classification"], "unmatched_dark_candidate")
        self.assertEqual(len(res_complete["persistentFixed"]), 1)
        self.assertEqual(res_complete["suppressedIntertidalIds"], ["sar-mudflat"])

        # Same detections when AIS coverage was absent MUST NOT label dark vessel
        res_absent = match_sar_and_ais_at_pass(dets, [], ais_coverage_state="absent")
        self.assertTrue(all(u["classification"] == "ais_unobserved_at_pass" for u in res_absent["unmatchedSar"]))

    def test_dark_sts_and_desalination_oil_slick_tti(self):
        dets = [
            SARDetection("hull-a", 26.9200, 49.8500, 260.0, -28.0),
            SARDetection("hull-b", 26.9204, 49.8502, 240.0, -28.0),  # ~49m apart
        ]
        sts = detect_dark_sts_pairs(dets, matched_ids=["hull-a"])
        self.assertEqual(len(sts), 1)
        self.assertEqual(sts[0]["darkHullCount"], 1)

        # Wind blowing from East (90°) -> pushes slick West toward Jubail desalination intake
        drift = project_oil_slick_drift(
            slick_lat=26.90,
            slick_lon=49.82,
            wind_speed_mps=6.5,
            wind_from_deg=90.0,
            intake_targets=[{"id": "swcc-jubail", "name": "Jubail Desalination Intake", "lat": 26.91, "lon": 49.70, "bufferM": 2000.0}],
        )
        self.assertTrue(drift["valid"])
        self.assertEqual(len(drift["impacts"]), 1)
        self.assertGreater(drift["impacts"][0]["timeToImpactHours"], 0)

        # Algal bloom rejected by FAI
        rejected = project_oil_slick_drift(26.90, 49.82, 6.5, 90.0, fai_algal_score=0.05)
        self.assertFalse(rejected["valid"])
        self.assertEqual(rejected["reason"], "rejected_algal_bloom_fai")

    def test_cross_domain_gnss_ew_fusion_and_emitter_cone(self):
        anomalies = detect_ais_kinematic_spoofing([
            {"mmsi": "403999000", "t": 1000.0, "lat": 26.8, "lon": 50.1},
            {"mmsi": "403999000", "t": 1060.0, "lat": 26.9, "lon": 50.1},  # ~11km in 60s -> ~185 m/s!
        ])
        self.assertEqual(len(anomalies), 1)
        cells = fuse_gnss_degradation_cells(
            air_reports=[{"lat": 26.85, "lon": 50.15, "nacP": 0, "nic": 0, "baroGeomAltitudeDeltaMetres": 620.0}],
            ais_spoof_events=anomalies,
            sar_ghost_events=[{"lat": 26.88, "lon": 50.12}],
        )
        self.assertEqual(cells[0]["classification"], "confirmed_multi_domain")
        cone = localize_surface_emitter_centroid([
            {"lat": 26.7, "lon": 50.0, "alt_m": 3000.0},
            {"lat": 27.1, "lon": 50.2, "alt_m": 10000.0},
        ])
        self.assertEqual(cone["sampleCount"], 2)


if __name__ == "__main__":
    unittest.main()
