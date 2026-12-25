"""Wave 4 Operational Triage, Desert Mobility, Study-Case Mechanics & Tip-and-Cue Playbooks.

Implements:
  1. Bridge/Underpass-Aware Road-Closure Verification & VoI Hospital/SRCA Inspection Router
  2. 4-Factor Dynamic Desert Track Mobility Scorer (GLO-30 + DSWx/MNDWI + NISAR + CAMS)
  3. Report-Lineage De-Duplicator (prevents forwarded feeds from masquerading as independent corroboration)
  4. FEMA/NIST Building Functional-Recovery & Household-Days Inspection Optimizer
  5. Autonomous "Tip-and-Cue" Standing Watchbox Playbook Evaluator
"""
from __future__ import annotations

from typing import Dict, List, Sequence


def evaluate_road_closure_triage(
    segments: Sequence[Dict[str, object]],
    inspection_delay_cost_per_min: float = 5.0,
) -> List[Dict[str, object]]:
    """Evaluate road segments intersecting flood/radar anomalies while distinguishing
    elevated bridges (bridge=yes) from flood-trap underpasses (tunnel=yes / layer<0),
    and rank inspection crew dispatches by Value-of-Information (VoI)."""
    ranked = []
    for seg in segments:
        is_bridge = bool(seg.get("bridge", False))
        is_underpass = bool(seg.get("tunnel", False)) or int(seg.get("layer", 0)) < 0
        flood_overlap = bool(seg.get("floodOverlap", False))
        radar_damage = float(seg.get("radarDamageScore", 0.0))  # NISAR CCD Z-score or PWTT t-score
        reports = int(seg.get("municipalReportCount", 0))
        pop = float(seg.get("worldPopIsolated", 0.0))
        detour_min = float(seg.get("detourMinutes", 0.0))
        dispatch_delay_min = float(seg.get("dispatchDelayMinutes", 15.0))

        # Elevated bridges are NOT closed by shallow under-bridge wadi water unless structural radar damage is present
        if is_bridge and flood_overlap and radar_damage < 3.0:
            status = "likely_passable_elevated_bridge"
            severity_weight = 0.25
        elif (is_underpass and flood_overlap) or radar_damage >= 3.0:
            status = "high_confidence_obstructed"
            severity_weight = 1.0
        elif flood_overlap or reports >= 2:
            status = "unverified_candidate_closure"
            severity_weight = 0.75
        else:
            status = "nominal"
            severity_weight = 0.0

        voi = (pop * detour_min * severity_weight) - (dispatch_delay_min * inspection_delay_cost_per_min)
        ranked.append({
            "segmentId": seg["id"],
            "name": seg.get("name", seg["id"]),
            "status": status,
            "bridge": is_bridge,
            "underpass": is_underpass,
            "voiScore": round(voi, 2),
            "worldPopIsolated": int(pop),
            "detourMinutes": detour_min,
            "epistemicNote": "Triaged satellite/report indicator; field inspector verdict required before formal reopening.",
        })
    ranked.sort(key=lambda r: r["voiScore"], reverse=True)
    return ranked


def score_desert_track_mobility(
    track_id: str,
    max_slope_deg: float,
    mndwi_wet_fraction: float,
    nisar_sand_drift_fraction: float,
    cams_visibility_km: float,
) -> Dict[str, object]:
    """4-factor passability model for unpaved desert corridors (OSM/Overture + optional Desert Maps)."""
    penalties = {
        "reliefSlope": min(1.0, max(0.0, (max_slope_deg - 8.0) / 22.0)),
        "wetSabkhaBogging": min(1.0, max(0.0, mndwi_wet_fraction / 0.35)),
        "aeolianSandDrift": min(1.0, max(0.0, nisar_sand_drift_fraction / 0.40)),
        "dustVisibility": min(1.0, max(0.0, (3.0 - cams_visibility_km) / 2.5)),
    }
    hazard = (
        0.25 * penalties["reliefSlope"]
        + 0.35 * penalties["wetSabkhaBogging"]
        + 0.25 * penalties["aeolianSandDrift"]
        + 0.15 * penalties["dustVisibility"]
    )
    if hazard >= 0.65 or penalties["wetSabkhaBogging"] >= 0.9 or cams_visibility_km < 0.5:
        verdict = "impassable"
    elif hazard >= 0.30:
        verdict = "caution_4x4_only"
    else:
        verdict = "passable"
    return {
        "schema": "emad.desert-mobility.v1",
        "trackId": track_id,
        "verdict": verdict,
        "hazardScore": round(hazard, 4),
        "factors": {k: round(v, 4) for k, v in penalties.items()},
    }


def deduplicate_report_lineage(reports: Sequence[Dict[str, object]]) -> Dict[str, object]:
    """Group multi-feed reports by (originalProducer, upstreamEventId) so forwarded copies
    never inflate independent corroboration counts."""
    groups: Dict[str, List[str]] = {}
    for rep in reports:
        orig = str(rep.get("originalProducer") or rep.get("sourceId") or "unknown").strip().lower()
        upstream = str(rep.get("upstreamEventId") or rep.get("id") or "").strip().lower()
        key = f"{orig}::{upstream}"
        groups.setdefault(key, []).append(str(rep.get("id", "")))
    return {
        "schema": "emad.lineage-dedup.v1",
        "rawReportCount": len(reports),
        "independentSourceCount": len(groups),
        "duplicateForwardedCount": len(reports) - len(groups),
        "lineageGroups": [{"lineageKey": k, "reportIds": v} for k, v in sorted(groups.items())],
    }


def rank_functional_recovery_inspections(facilities: Sequence[Dict[str, object]]) -> List[Dict[str, object]]:
    """FEMA P-2055 / NIST functional-recovery sequencer minimizing household-days displaced
    and hospital bed-hours offline per inspection hour."""
    ordered = []
    for fac in facilities:
        households = float(fac.get("householdsDisplaced", 0.0))
        bed_hours = float(fac.get("hospitalBedHoursPerDay", 0.0))
        inspect_hours = max(0.5, float(fac.get("inspectionHours", 2.0)))
        reopen_prob = min(1.0, max(0.0, float(fac.get("safeReoccupancyProbability", 0.5))))
        impact_per_day = households + 4.0 * bed_hours
        priority = (impact_per_day * reopen_prob) / inspect_hours
        ordered.append({
            "facilityId": fac["id"],
            "name": fac.get("name", fac["id"]),
            "stage": fac.get("recoveryStage", "physical_damage"),
            "priorityPerInspectionHour": round(priority, 2),
        })
    ordered.sort(key=lambda x: x["priorityPerInspectionHour"], reverse=True)
    return ordered


def evaluate_tip_and_cue_playbooks(events: Sequence[Dict[str, object]]) -> List[Dict[str, object]]:
    """Autonomous Tip-and-Cue standing watchbox playbooks translating incoming thermal,
    hazard, or maritime anomalies into bounded sensor capture & watchbox arming intents."""
    cues = []
    for ev in events:
        kind = str(ev.get("kind", "")).lower()
        aoi = ev.get("aoi")
        if kind == "firms_thermal_spike" and float(ev.get("frpMw", 0.0)) >= 25.0:
            cues.append({
                "playbook": "thermal_to_swir_dnbr",
                "triggerId": ev.get("id"),
                "recommendedSensors": ["sentinel-2b", "sentinel-2c", "hls-s30"],
                "analysisJobKind": "DNBR_SERIES",
                "aoi": aoi,
            })
        elif kind in ("ncm_cap_flood", "gdacs_flood"):
            cues.append({
                "playbook": "flood_to_sar_dswx_road_triage",
                "triggerId": ev.get("id"),
                "recommendedSensors": ["sentinel-1c", "sentinel-1d", "opera-dswx-s1"],
                "analysisJobKind": "SAR_PWTT",
                "aoi": aoi,
            })
        elif kind == "ais_dark_loiter":
            cues.append({
                "playbook": "loiter_to_sar_maritime_watchbox",
                "triggerId": ev.get("id"),
                "recommendedSensors": ["sentinel-1c", "sentinel-1d"],
                "armWatchboxMode": "swath_burst_raw",
                "aoi": aoi,
            })
    return cues
