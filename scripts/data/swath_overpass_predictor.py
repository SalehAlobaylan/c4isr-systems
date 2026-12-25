"""Multi-Fleet Off-Nadir Sensor-Swath Overpass Predictor & AIS Watchbox Arming.

Computes sensor-swath ground footprints (not just nadir subpoints!) for:
  - Sentinel-1C / Sentinel-1D IW: right-looking, 29°-46° incidence, 250 km swath
  - NISAR L-band: left-looking, 33°-47° incidence, 240 km swath
  - Sentinel-2B / Sentinel-2C MSI: nadir, 290 km swath

Outputs exact AOI intersection windows and auto-armed AIS/ADS-B Watchbox
high-rate burst schedules [t_pass - pre_margin, t_pass + post_margin].
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import math
from typing import Dict, List, Sequence, Tuple

EARTH_RADIUS_KM = 6371.0088


@dataclass(frozen=True)
class SensorSwathSpec:
    name: str
    altitude_km: float
    look_side: str  # "right" | "left" | "nadir"
    near_incidence_deg: float
    far_incidence_deg: float
    swath_width_km: float


FLEET_SWATHS: Dict[str, SensorSwathSpec] = {
    "sentinel-1c": SensorSwathSpec("sentinel-1c", 693.0, "right", 29.0, 46.0, 250.0),
    "sentinel-1d": SensorSwathSpec("sentinel-1d", 693.0, "right", 29.0, 46.0, 250.0),
    "nisar": SensorSwathSpec("nisar", 747.0, "left", 33.0, 47.0, 240.0),
    "sentinel-2b": SensorSwathSpec("sentinel-2b", 786.0, "nadir", 0.0, 10.3, 290.0),
    "sentinel-2c": SensorSwathSpec("sentinel-2c", 786.0, "nadir", 0.0, 10.3, 290.0),
}


def _off_nadir_ground_range_km(alt_km: float, incidence_deg: float) -> float:
    """Convert surface incidence angle to ground range from nadir subpoint (spherical Earth)."""
    if incidence_deg <= 0.0:
        return 0.0
    inc_rad = math.radians(incidence_deg)
    sin_look = (EARTH_RADIUS_KM / (EARTH_RADIUS_KM + alt_km)) * math.sin(inc_rad)
    look_rad = math.asin(min(1.0, max(-1.0, sin_look)))
    central_angle = inc_rad - look_rad
    return EARTH_RADIUS_KM * central_angle


def swath_ground_interval_km(spec: SensorSwathSpec) -> Tuple[float, float]:
    """Return signed cross-track ground range interval (min_km, max_km) relative to
    the satellite's velocity vector (+ = right of track, - = left of track)."""
    if spec.look_side == "nadir":
        half = spec.swath_width_km / 2.0
        return (-half, half)
    near_km = _off_nadir_ground_range_km(spec.altitude_km, spec.near_incidence_deg)
    far_km = _off_nadir_ground_range_km(spec.altitude_km, spec.far_incidence_deg)
    if spec.look_side == "right":
        return (near_km, far_km)
    return (-far_km, -near_km)


def cross_track_distance_km(
    sub_lat: float,
    sub_lon: float,
    heading_deg: float,
    target_lat: float,
    target_lon: float,
) -> Tuple[float, float]:
    """Compute local tangent-plane (along_track_km, signed_cross_track_km) of target
    relative to satellite subpoint (+cross_track = right of flight heading)."""
    lat_r = math.radians(sub_lat)
    d_north = (target_lat - sub_lat) * 111.132
    d_east = (target_lon - sub_lon) * 111.320 * math.cos(lat_r)
    h_rad = math.radians(heading_deg)
    ux, uy = math.sin(h_rad), math.cos(h_rad)  # along-track unit (east, north)
    rx, ry = math.cos(h_rad), -math.sin(h_rad)  # right-of-track unit (east, north)
    along = d_east * ux + d_north * uy
    cross = d_east * rx + d_north * ry
    return (along, cross)


def predict_swath_passes(
    sensor_name: str,
    track_samples: Sequence[Dict[str, object]],
    target_lat: float,
    target_lon: float,
    pre_arm_minutes: int = 45,
    post_arm_minutes: int = 45,
    along_track_gate_km: float = 120.0,
) -> List[Dict[str, object]]:
    """Identify overpass windows where `sensor_name`'s off-nadir swath covers (target_lat, target_lon)
    and generate auto-armed AIS/ADS-B watchbox burst schedules."""
    spec = FLEET_SWATHS.get(sensor_name.lower())
    if spec is None:
        raise ValueError(f"Unsupported sensor swath spec: {sensor_name}")
    min_ct, max_ct = swath_ground_interval_km(spec)
    hits: List[Tuple[datetime, float, float]] = []

    for sample in track_samples:
        at = sample["at"]
        if isinstance(at, str):
            at = datetime.fromisoformat(at.replace("Z", "+00:00")).astimezone(timezone.utc)
        along, cross = cross_track_distance_km(
            float(sample["lat"]),
            float(sample["lon"]),
            float(sample["heading_deg"]),
            target_lat,
            target_lon,
        )
        if abs(along) <= along_track_gate_km and (min_ct <= cross <= max_ct):
            hits.append((at, along, cross))

    if not hits:
        return []

    # Group consecutive hits within 15 minutes into distinct overpass windows
    passes: List[List[Tuple[datetime, float, float]]] = [[hits[0]]]
    for item in hits[1:]:
        if (item[0] - passes[-1][-1][0]).total_seconds() <= 900:
            passes[-1].append(item)
        else:
            passes.append([item])

    results: List[Dict[str, object]] = []
    for group in passes:
        closest = min(group, key=lambda x: abs(x[1]))
        t_pass = closest[0]
        results.append({
            "schema": "emad.swath-overpass.v1",
            "sensor": spec.name,
            "lookSide": spec.look_side,
            "swathGroundRangeKm": [round(min_ct, 1), round(max_ct, 1)],
            "passTimeUtc": t_pass.isoformat(),
            "crossTrackOffsetKm": round(closest[2], 2),
            "watchboxBurstFromUtc": (t_pass - timedelta(minutes=pre_arm_minutes)).isoformat(),
            "watchboxBurstToUtc": (t_pass + timedelta(minutes=post_arm_minutes)).isoformat(),
        })
    return results
