"""Unit tests for Wave 4 Operational Triage, Desert Mobility, Lineage De-Dup, Recovery & Tip-and-Cue."""
import unittest

from operational_triage import (
    deduplicate_report_lineage,
    evaluate_road_closure_triage,
    evaluate_tip_and_cue_playbooks,
    rank_functional_recovery_inspections,
    score_desert_track_mobility,
)


class Wave4OperationalSolutionsTests(unittest.TestCase):
    def test_bridge_vs_underpass_road_triage_and_voi_ranking(self):
        segs = [
            {"id": "bridge-1", "bridge": True, "floodOverlap": True, "radarDamageScore": 0.8, "worldPopIsolated": 20000, "detourMinutes": 25},
            {"id": "underpass-1", "tunnel": True, "floodOverlap": True, "radarDamageScore": 1.2, "worldPopIsolated": 15000, "detourMinutes": 30},
        ]
        ranked = evaluate_road_closure_triage(segs)
        self.assertEqual(ranked[0]["segmentId"], "underpass-1")
        self.assertEqual(ranked[0]["status"], "high_confidence_obstructed")
        self.assertEqual(ranked[1]["status"], "likely_passable_elevated_bridge")

    def test_4factor_desert_mobility_verdicts(self):
        wet = score_desert_track_mobility("trk-wadi", max_slope_deg=6.0, mndwi_wet_fraction=0.40, nisar_sand_drift_fraction=0.10, cams_visibility_km=8.0)
        self.assertEqual(wet["verdict"], "impassable")
        clear = score_desert_track_mobility("trk-gravel", max_slope_deg=4.0, mndwi_wet_fraction=0.0, nisar_sand_drift_fraction=0.05, cams_visibility_km=10.0)
        self.assertEqual(clear["verdict"], "passable")

    def test_lineage_deduplication_prevents_false_corroboration(self):
        res = deduplicate_report_lineage([
            {"id": "r1", "sourceId": "gdacs", "originalProducer": "nasa-firms", "upstreamEventId": "viirs-9981"},
            {"id": "r2", "sourceId": "eonet", "originalProducer": "nasa-firms", "upstreamEventId": "viirs-9981"},
            {"id": "r3", "sourceId": "ncm-cap", "originalProducer": "saudi-ncm", "upstreamEventId": "cap-42"},
        ])
        self.assertEqual(res["rawReportCount"], 3)
        self.assertEqual(res["independentSourceCount"], 2)
        self.assertEqual(res["duplicateForwardedCount"], 1)

    def test_functional_recovery_and_tip_and_cue_playbooks(self):
        facs = rank_functional_recovery_inspections([
            {"id": "apt-1", "householdsDisplaced": 40, "inspectionHours": 4.0, "safeReoccupancyProbability": 0.7},
            {"id": "hosp-1", "householdsDisplaced": 0, "hospitalBedHoursPerDay": 240, "inspectionHours": 2.0, "safeReoccupancyProbability": 0.8},
        ])
        self.assertEqual(facs[0]["facilityId"], "hosp-1")

        cues = evaluate_tip_and_cue_playbooks([
            {"id": "ev-1", "kind": "firms_thermal_spike", "frpMw": 48.0, "aoi": [49.5, 26.8, 50.0, 27.1]},
            {"id": "ev-2", "kind": "ncm_cap_flood", "aoi": [39.1, 21.4, 39.3, 21.6]},
            {"id": "ev-3", "kind": "ais_dark_loiter", "aoi": [49.7, 26.9, 50.1, 27.2]},
        ])
        self.assertEqual(len(cues), 3)
        self.assertEqual(cues[0]["analysisJobKind"], "DNBR_SERIES")
        self.assertEqual(cues[2]["armWatchboxMode"], "swath_burst_raw")


if __name__ == "__main__":
    unittest.main()
