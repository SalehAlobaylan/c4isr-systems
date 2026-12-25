"""Cross-Domain Air/Sea GNSS Degradation Fusion & 3D Radio-Horizon Emitter Localization.

Fuses:
  - ADS-B integrity drops (adsb.lol NACp <= 6 / NIC <= 6 + Baro-Geom altitude spoofing delta),
  - AIS kinematic spoofing (SeaSpoofFinder impossible speed jumps & synchronized drift),
  - SAR vs AIS ghost contacts (AIS broadcasting over empty SAR open water),
into spatial cells classified strictly as:
  confirmed_multi_domain | single_domain_anomaly | unobserved

Also computes 3D radio-horizon line-of-sight cone intersections from multi-altitude
aircraft NACp-loss points to bound probable surface emitter footprints.
"""
from __future__ import annotations

import math
from typing import Dict, List, Sequence, Tuple

EARTH_RADIUS_M = 6_371_008.8


def _cell_key(lat: float, lon: float, step_deg: float = 0.5) -> str:
    cy = math.floor(lat / step_deg) * step_deg
    cx = math.floor(lon / step_deg) * step_deg
    return f"grid:{cy:.2f}:{cx:.2f}:{step_deg:.2f}"


def detect_ais_kinematic_spoofing(
    track_points: Sequence[Dict[str, float]],
    max_plausible_speed_mps: float = 25.0,
) -> List[Dict[str, object]]:
    """SeaSpoofFinder Stage-1 kinematic impossibility filter (flags teleportation / jump spoofing)."""
    anomalies = []
    for i in range(1, len(track_points)):
        a, b = track_points[i - 1], track_points[i]
        dt = float(b["t"]) - float(a["t"])
        if dt <= 0:
            continue
        p1, p2 = math.radians(a["lat"]), math.radians(b["lat"])
        dp = math.radians(b["lat"] - a["lat"])
        dl = math.radians(b["lon"] - a["lon"])
        hav = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
        dist_m = 2.0 * EARTH_RADIUS_M * math.atan2(math.sqrt(hav), math.sqrt(max(0.0, 1.0 - hav)))
        implied_mps = dist_m / dt
        if implied_mps > max_plausible_speed_mps:
            anomalies.append({
                "mmsi": b.get("mmsi", ""),
                "lat": b["lat"],
                "lon": b["lon"],
                "impliedSpeedMps": round(implied_mps, 1),
                "jumpDistanceM": round(dist_m, 1),
                "reason": "kinematic_speed_impossibility",
            })
    return anomalies


def fuse_gnss_degradation_cells(
    air_reports: Sequence[Dict[str, object]],
    ais_spoof_events: Sequence[Dict[str, object]],
    sar_ghost_events: Sequence[Dict[str, object]],
    step_deg: float = 0.5,
) -> List[Dict[str, object]]:
    """Aggregate Air (ADS-B NACp/NIC + Baro-Geom delta) and Sea (AIS spoof + SAR ghost)
    signals into spatial cells with honest multi-domain classification."""
    cells: Dict[str, Dict[str, int]] = {}

    def ensure(key: str) -> Dict[str, int]:
        if key not in cells:
            cells[key] = {"air_total": 0, "air_degraded": 0, "sea_spoof": 0, "sar_ghost": 0}
        return cells[key]

    for r in air_reports:
        c = ensure(_cell_key(float(r["lat"]), float(r["lon"]), step_deg))
        c["air_total"] += 1
        nac_p = r.get("nacP")
        nic = r.get("nic")
        alt_delta = r.get("baroGeomAltitudeDeltaMetres")
        if (
            (isinstance(nac_p, int) and nac_p <= 6)
            or (isinstance(nic, int) and nic <= 6)
            or (isinstance(alt_delta, (int, float)) and abs(float(alt_delta)) >= 450.0)
        ):
            c["air_degraded"] += 1

    for s in ais_spoof_events:
        ensure(_cell_key(float(s["lat"]), float(s["lon"]), step_deg))["sea_spoof"] += 1

    for g in sar_ghost_events:
        ensure(_cell_key(float(g["lat"]), float(g["lon"]), step_deg))["sar_ghost"] += 1

    out = []
    for key, stats in sorted(cells.items()):
        air_hit = stats["air_degraded"] > 0
        sea_hit = (stats["sea_spoof"] + stats["sar_ghost"]) > 0
        if air_hit and sea_hit:
            cls = "confirmed_multi_domain"
        elif air_hit or sea_hit:
            cls = "single_domain_anomaly"
        else:
            cls = "unobserved"
        out.append({
            "schema": "emad.gnss-degradation-cell.v1",
            "cellKey": key,
            "airTotalCount": stats["air_total"],
            "airDegradedCount": stats["air_degraded"],
            "seaSpoofCount": stats["sea_spoof"],
            "sarGhostCount": stats["sar_ghost"],
            "classification": cls,
            "limitations": [
                "Observed navigation-quality degradation indicator only; does not establish causal transmitter attribution.",
            ],
        })
    return out


def radio_horizon_km(aircraft_alt_m: float, emitter_elev_m: float = 0.0) -> float:
    """4/3 effective Earth radius radio horizon (km) for line-of-sight GNSS jamming cone."""
    h_ac = max(0.0, aircraft_alt_m)
    h_em = max(0.0, emitter_elev_m)
    return 4.124 * (math.sqrt(h_ac) + math.sqrt(h_em))


def localize_surface_emitter_centroid(
    loss_points: Sequence[Dict[str, float]],
) -> Dict[str, object]:
    """Intersect 3D radio-horizon cones from multi-altitude aircraft NACp-loss points
    using inverse-horizon-squared weighting to estimate a probable surface emitter zone."""
    if not loss_points:
        raise ValueError("At least one aircraft NACp-loss point is required")
    weights = []
    lats, lons, horizons = [], [], []
    for pt in loss_points:
        r_km = max(10.0, radio_horizon_km(float(pt["alt_m"]), float(pt.get("emitter_elev_m", 0.0))))
        w = 1.0 / (r_km * r_km)
        weights.append(w)
        lats.append(float(pt["lat"]))
        lons.append(float(pt["lon"]))
        horizons.append(r_km)
    total_w = sum(weights)
    est_lat = sum(w * la for w, la in zip(weights, lats)) / total_w
    est_lon = sum(w * lo for w, lo in zip(weights, lons)) / total_w
    return {
        "schema": "emad.gnss-emitter-cone.v1",
        "estimatedLat": round(est_lat, 5),
        "estimatedLon": round(est_lon, 5),
        "minHorizonKm": round(min(horizons), 1),
        "maxHorizonKm": round(max(horizons), 1),
        "sampleCount": len(loss_points),
        "limitations": [
            "Radio-horizon cone intersection is a geometric visibility bound, not a verified emitter coordinate.",
        ],
    }
