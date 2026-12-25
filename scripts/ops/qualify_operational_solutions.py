"""Offline SHA-256 Qualification Gates for EMAD Operational Solutions 1-5.

Validates all 5 pinned operational gates deterministically before enabling live polling:
  - Gate 1: Riyadh/Jeddah Flood + 940 Road Triage (bridge vs underpass + VoI + lineage dedup)
  - Gate 2: Jubail Sentinel-1C/1D + GEBCO_2026 + AIS Watchbox (0 intertidal FPs, <100m
            azimuth-shift residual, dark STS, deterministic ais_unobserved_at_pass on gap)
  - Gate 3: Coastal Desalination Oil-Slick Early Warning (3-10 m/s METAR gate + FAI algal
            rejection + Jubail SWCC TTI + t-24h upwind backtracking)
  - Gate 4: 3-Pass NISAR GSLC CCD + OmniCloudMask Desert Mobility (0 dune FPs, reproducible
            washout findingGeometry SHA-256, bright sand clear mask, khabra water states)
  - Gate 5: Cross-Domain Air/Sea GNSS Degradation (Air NACp=0 + AIS jump + SAR ghost ->
            confirmed_multi_domain + 3D radio-horizon emitter bound + non-attribution disclaimer)
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RUNNER = ROOT / "scripts" / "data" / "operational_runner.py"


def invoke(command: str, payload: dict) -> dict:
    proc = subprocess.run(
        [sys.executable, str(RUNNER), command],
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        check=True,
    )
    return json.loads(proc.stdout)


def gate_1_road_triage() -> None:
    out = invoke("road_triage", {"corridor": "riyadh"})
    segs = out["segments"]
    assert segs[0]["underpass"] is True and segs[0]["status"] == "high_confidence_obstructed", segs[0]
    bridge = next(s for s in segs if s["bridge"] is True)
    assert bridge["status"] == "likely_passable_elevated_bridge", bridge
    assert bridge["fieldInspectorVerdict"] == "pending_field_inspection"
    dedup = out["lineageDedup"]
    assert dedup["independentSourceCount"] < dedup["rawReportCount"], dedup
    print(f"[PASS] Gate 1 (Road Triage): top VoI={segs[0]['voiScore']}, bridge cleared, receipt={out['receiptSha256'][:12]}")


def gate_2_maritime_mda() -> None:
    full = invoke("maritime_mda", {"corridor": "jubail", "aisCoverageState": "complete"})
    s = full["summary"]
    assert s["suppressedIntertidalCount"] >= 1, s
    assert s["maxCooperativeResidualM"] < 100.0, s
    assert s["darkStsCount"] >= 1, s
    assert s["unmatchedDarkCount"] >= 1, s
    assert s["ghostAisCount"] >= 1, s

    gapped = invoke("maritime_mda", {"corridor": "jubail", "aisCoverageState": "absent"})
    gs = gapped["summary"]
    assert gs["unmatchedDarkCount"] == 0, gs
    assert gs["unobservedGapCount"] >= 1, gs
    print(
        f"[PASS] Gate 2 (Maritime MDA): residual={s['maxCooperativeResidualM']}m, "
        f"intertidal_suppressed={s['suppressedIntertidalCount']}, gap_unobserved={gs['unobservedGapCount']}"
    )


def gate_3_oil_slick() -> None:
    valid = invoke("oil_slick", {"corridor": "jubail", "windSpeedMps": 6.2, "windFromDeg": 38.0})
    assert valid["summary"]["valid"] is True, valid["summary"]
    assert len(valid["impacts"]) >= 1, valid
    assert valid["impacts"][0]["timeToImpactHours"] is not None
    assert "backtrack24hOrigin" in valid["drift"]

    calm = invoke("oil_slick", {"corridor": "jubail", "windSpeedMps": 1.8, "windFromDeg": 38.0})
    assert calm["summary"]["valid"] is False
    assert calm["summary"]["rejectionReason"] == "wind_outside_3_to_10_mps_sar_validity_window"

    algal = invoke("oil_slick", {"corridor": "jubail", "windSpeedMps": 6.2, "faiAlgalScore": 0.05})
    assert algal["summary"]["valid"] is False
    assert algal["summary"]["rejectionReason"] == "rejected_algal_bloom_fai"
    print(
        f"[PASS] Gate 3 (Oil Slick): TTI={valid['impacts'][0]['timeToImpactHours']}h, "
        f"calm-water & FAI algal gates verified"
    )


def gate_4_desert_mobility() -> None:
    a = invoke("desert_mobility", {"corridor": "nafud_qassim"})
    b = invoke("desert_mobility", {"corridor": "nafud_qassim"})
    s = a["summary"]
    assert s["nisarDuneFalsePositives"] == 0, s
    assert s["nisarWashoutTruePositives"] >= 10, s
    assert s["washoutFindingSha256"] == b["summary"]["washoutFindingSha256"], "Non-deterministic washout hash"
    assert s["sandClearMaskPercent"] == 100.0, s
    pool_states = {p["status"] for p in a["waterPools"]}
    assert pool_states == {"wet_verified", "dry", "recently_burned_scrub"}, pool_states
    print(
        f"[PASS] Gate 4 (Desert Mobility): dune_fp=0, washout_tp={s['nisarWashoutTruePositives']}, "
        f"hash={s['washoutFindingSha256'][:12]}"
    )


def gate_5_gnss_ew() -> None:
    out = invoke("gnss_ew", {})
    s = out["summary"]
    assert s["confirmedMultiDomainCount"] >= 1, s
    assert s["aisSpoofAnomalyCount"] >= 1, s
    assert out["emitterEstimate"] is not None
    assert any("attribution" in lim.lower() for lim in s["limitations"])
    print(
        f"[PASS] Gate 5 (GNSS EW): multi_domain_cells={s['confirmedMultiDomainCount']}, "
        f"emitter_bound={out['emitterEstimate']['estimatedLat']},{out['emitterEstimate']['estimatedLon']}"
    )


def main() -> None:
    gate_1_road_triage()
    gate_2_maritime_mda()
    gate_3_oil_slick()
    gate_4_desert_mobility()
    gate_5_gnss_ew()
    print("ALL 5 OPERATIONAL QUALIFICATION GATES PASSED.")


if __name__ == "__main__":
    main()
