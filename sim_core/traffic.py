"""Operational Civilian Airspace & Maritime Traffic Model (EXERCISE_INPUT / Live LVC).

Converts admitted ``PUBLIC_EVIDENCE`` moving tracks (OpenSky ADS-B aircraft and
AISStream commercial vessels delivered via ``WorldContextBundle``) or
deterministic biome-appropriate Saudi civil aviation & maritime corridors into
3D ENU ``CivilianTrack`` objects with:
  - Piecewise-linear multi-waypoint trajectories (Historical Time-Machine)
  - Honest reception-gap modeling (transponder IFF dropout + expanding dead-reckoned
    uncertainty safety volume during ``report_gap`` / ``quarantined_report`` windows)
  - Live LVC dynamic kinematic updates without mutating ``PUBLIC_EVIDENCE``
  - 3D cylindrical airspace & coastal maritime vessel deconfliction.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import hashlib
import math
from pathlib import Path
from typing import TYPE_CHECKING, Any

import numpy as np

from .environment import EnvironmentModel
from .world_context import (
    ORIGIN_OBSERVED,
    ORIGIN_SYNTHETIC,
    ReceptionGap,
    WorldContextBundle,
    WorldTrafficTrack,
)

if TYPE_CHECKING:
    pass

AIRLINER_SAFETY_RADIUS_M = 1500.0
AIRLINER_SAFETY_HALF_HEIGHT_M = 450.0
VESSEL_SAFETY_RADIUS_M = 450.0
VESSEL_SAFETY_HALF_HEIGHT_M = 120.0


@dataclass(frozen=True)
class CivilianTrack:
    id: str
    callsign: str
    kind: str  # civilian_airliner | commercial_vessel
    source: str  # observed-opensky | observed-ais | synthetic/saudi-civil-corridor
    start_enu: list[float]  # [east, north, up]
    vel_enu: list[float]  # [ve, vn, vu]
    safety_radius_m: float = AIRLINER_SAFETY_RADIUS_M
    safety_half_height_m: float = AIRLINER_SAFETY_HALF_HEIGHT_M
    squawk: str = "2401"
    iff_cooperative: bool = True
    epistemic_origin: str = ORIGIN_SYNTHETIC
    identity_claim: str = ""
    attribution: str = ""
    affiliation: str = "unassessed"
    # Optional historical multi-point trajectory: ((t_s, east, north, up), ...)
    waypoints: tuple[tuple[float, float, float, float], ...] = field(default_factory=tuple)
    # Optional explicit reception gaps: ((from_s, to_s, reason), ...)
    gaps: tuple[tuple[float, float, str], ...] = field(default_factory=tuple)

    def position_at(self, t_s: float) -> np.ndarray:
        t = float(t_s)
        if len(self.waypoints) >= 2:
            if t <= self.waypoints[0][0]:
                t0, e0, n0, u0 = self.waypoints[0]
                t1, e1, n1, u1 = self.waypoints[1]
                dt_seg = max(t1 - t0, 1e-3)
                ve, vn, vu = (e1 - e0) / dt_seg, (n1 - n0) / dt_seg, (u1 - u0) / dt_seg
                return np.array([e0 + (t - t0) * ve, n0 + (t - t0) * vn, u0 + (t - t0) * vu], dtype=np.float64)
            if t >= self.waypoints[-1][0]:
                t0, e0, n0, u0 = self.waypoints[-2]
                t1, e1, n1, u1 = self.waypoints[-1]
                dt_seg = max(t1 - t0, 1e-3)
                ve, vn, vu = (e1 - e0) / dt_seg, (n1 - n0) / dt_seg, (u1 - u0) / dt_seg
                return np.array([e1 + (t - t1) * ve, n1 + (t - t1) * vn, u1 + (t - t1) * vu], dtype=np.float64)
            for i in range(len(self.waypoints) - 1):
                t0, e0, n0, u0 = self.waypoints[i]
                t1, e1, n1, u1 = self.waypoints[i + 1]
                if t0 <= t <= t1:
                    frac = (t - t0) / max(t1 - t0, 1e-6)
                    return np.array(
                        [e0 + frac * (e1 - e0), n0 + frac * (n1 - n0), u0 + frac * (u1 - u0)],
                        dtype=np.float64,
                    )
        s = np.asarray(self.start_enu, dtype=np.float64)
        v = np.asarray(self.vel_enu, dtype=np.float64)
        return s + t * v

    def gap_state_at(self, t_s: float) -> tuple[bool, float, str]:
        """Return ``(in_gap, elapsed_in_gap_s, reason)`` at virtual time ``t_s``."""
        t = float(t_s)
        for fs, ts, reason in self.gaps:
            if fs <= t <= ts:
                return True, max(0.0, t - fs), reason
        return False, 0.0, ""

    def iff_cooperative_at(self, t_s: float) -> bool:
        """During an explicit ADS-B/AIS reception gap, cooperative transponder lock drops."""
        in_gap, _, _ = self.gap_state_at(t_s)
        if in_gap:
            return False
        return bool(self.iff_cooperative)

    def gap_uncertainty_m(self, t_s: float) -> float:
        """Growing dead-reckoning horizontal uncertainty radius during reception blackouts."""
        in_gap, elapsed, _ = self.gap_state_at(t_s)
        if not in_gap:
            return 0.0
        if self.kind == "commercial_vessel":
            return min(450.0, 6.0 * elapsed)
        return min(1800.0, 35.0 * elapsed)

    def sample_trajectory(self, duration_s: float, dt_s: float = 1.0) -> list[dict[str, Any]]:
        n = max(2, int(math.ceil(duration_s / max(dt_s, 0.2))) + 1)
        out = []
        for i in range(n):
            t = min(duration_s, i * dt_s)
            p = self.position_at(t)
            in_gap, _, reason = self.gap_state_at(t)
            item: dict[str, Any] = {"tS": round(t, 2), "enu": [round(float(v), 1) for v in p]}
            if in_gap:
                item["inGap"] = True
                item["gapReason"] = reason
                item["uncertaintyM"] = round(self.gap_uncertainty_m(t), 1)
            out.append(item)
        return out

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "callsign": self.callsign,
            "kind": self.kind,
            "source": self.source,
            "epistemicOrigin": self.epistemic_origin,
            "identityClaim": self.identity_claim,
            "attribution": self.attribution,
            "affiliation": self.affiliation,
            "start_enu": list(self.start_enu),
            "vel_enu": list(self.vel_enu),
            "safety_radius_m": self.safety_radius_m,
            "safety_half_height_m": self.safety_half_height_m,
            "squawk": self.squawk,
            "iff_cooperative": self.iff_cooperative,
            "gaps": [{"fromS": round(a, 2), "toS": round(b, 2), "reason": r} for a, b, r in self.gaps],
            "waypointCount": len(self.waypoints),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "CivilianTrack":
        gaps_raw = data.get("gaps") or []
        gaps = tuple(
            (float(g.get("fromS", 0.0)), float(g.get("toS", 0.0)), str(g.get("reason") or "report_gap"))
            for g in gaps_raw
            if isinstance(g, dict)
        )
        return cls(
            id=str(data["id"]),
            callsign=str(data.get("callsign") or data["id"]),
            kind=str(data.get("kind", "civilian_airliner")),
            source=str(data.get("source", "synthetic/saudi-civil-corridor")),
            start_enu=[float(v) for v in data["start_enu"]],
            vel_enu=[float(v) for v in data["vel_enu"]],
            safety_radius_m=float(data.get("safety_radius_m", AIRLINER_SAFETY_RADIUS_M)),
            safety_half_height_m=float(data.get("safety_half_height_m", AIRLINER_SAFETY_HALF_HEIGHT_M)),
            squawk=str(data.get("squawk", "2401")),
            iff_cooperative=bool(data.get("iff_cooperative", True)),
            epistemic_origin=str(data.get("epistemicOrigin", ORIGIN_SYNTHETIC)),
            identity_claim=str(data.get("identityClaim", "")),
            attribution=str(data.get("attribution", "")),
            affiliation=str(data.get("affiliation", "unassessed")),
            gaps=gaps,
        )

    @classmethod
    def from_world_track(cls, wt: WorldTrafficTrack, *, anchor_t_s: float = 0.0) -> "CivilianTrack":
        is_vessel = wt.kind == "commercial_vessel"
        start = list(wt.start_enu or [0.0, 0.0, 0.0])
        vel = list(wt.vel_enu or [0.0, 0.0, 0.0])
        # Shift start_enu backwards by anchor_t_s when upserting live tracks mid-session
        if abs(anchor_t_s) > 1e-6 and not wt.samples:
            start = [
                round(start[0] - vel[0] * anchor_t_s, 1),
                round(start[1] - vel[1] * anchor_t_s, 1),
                round(start[2] - vel[2] * anchor_t_s, 1),
            ]
        waypoints = tuple(
            (float(s.t_s), float(s.enu[0]), float(s.enu[1]), float(s.enu[2]))
            for s in wt.samples
            if s.enu is not None and len(s.enu) >= 3
        )
        gaps = tuple((float(g.from_s), float(g.to_s), g.reason) for g in wt.gaps)
        src_label = f"observed/{'ais' if is_vessel else 'opensky'}" if wt.epistemic_origin == ORIGIN_OBSERVED else "synthetic/saudi-civil-corridor"
        return cls(
            id=wt.id,
            callsign=wt.callsign,
            kind=wt.kind,
            source=src_label,
            start_enu=start,
            vel_enu=vel,
            safety_radius_m=VESSEL_SAFETY_RADIUS_M if is_vessel else AIRLINER_SAFETY_RADIUS_M,
            safety_half_height_m=VESSEL_SAFETY_HALF_HEIGHT_M if is_vessel else AIRLINER_SAFETY_HALF_HEIGHT_M,
            squawk=wt.squawk or ("AIS" if is_vessel else "2401"),
            iff_cooperative=bool(wt.iff_cooperative),
            epistemic_origin=wt.epistemic_origin,
            identity_claim=wt.identity_claim,
            attribution=wt.attribution,
            affiliation=wt.affiliation or "unassessed",
            waypoints=waypoints,
            gaps=gaps,
        )


def synthesize_civilian_traffic(
    env: EnvironmentModel,
    *,
    duration_s: float = 120.0,
    seed: int = 20260417,
    n_airliners: int = 2,
) -> list[CivilianTrack]:
    """Deterministic biome-scaled civilian airliner (& coastal vessel) tracks frozen as EXERCISE_INPUT."""
    span_e = env.east_max - env.east_min
    span_n = env.north_max - env.north_min
    cx = 0.5 * (env.east_min + env.east_max)
    cy = 0.5 * (env.north_min + env.north_max)
    g_med = float(env.up_median)

    h_int = int(hashlib.sha256(f"{env.manifest_sha256}:{seed}".encode("utf-8")).hexdigest()[:8], 16)
    rng = np.random.default_rng(h_int)

    callsigns = ["SVA142", "NAS418", "FYN206", "SVA891"]
    tracks: list[CivilianTrack] = []

    for i in range(max(0, min(4, n_airliners))):
        if i == 0:
            start_e = env.east_min - 0.10 * span_e
            start_n = cy + (0.18 + float(rng.uniform(-0.08, 0.08))) * span_n
            end_e = env.east_max + 0.10 * span_e
            end_n = cy - (0.12 + float(rng.uniform(-0.08, 0.08))) * span_n
            agl_m = float(rng.uniform(850.0, 1150.0))
            spd = min(195.0, max(75.0, math.hypot(end_e - start_e, end_n - start_n) / max(duration_s * 0.78, 35.0)))
        else:
            start_e = cx + (0.24 if i % 2 else -0.24) * span_e
            start_n = env.north_min - 0.12 * span_n
            end_e = cx - (0.18 if i % 2 else -0.18) * span_e
            end_n = env.north_max + 0.12 * span_n
            agl_m = float(rng.uniform(1350.0, 1850.0))
            spd = min(220.0, max(90.0, math.hypot(end_e - start_e, end_n - start_n) / max(duration_s * 0.82, 35.0)))

        dx, dy = end_e - start_e, end_n - start_n
        d_len = max(math.hypot(dx, dy), 1.0)
        ve, vn = spd * dx / d_len, spd * dy / d_len
        tracks.append(
            CivilianTrack(
                id=f"civ-air-{i + 1}",
                callsign=callsigns[i % len(callsigns)],
                kind="civilian_airliner",
                source="synthetic/saudi-civil-corridor",
                start_enu=[round(start_e, 1), round(start_n, 1), round(g_med + agl_m, 1)],
                vel_enu=[round(ve, 2), round(vn, 2), 0.0],
                safety_radius_m=AIRLINER_SAFETY_RADIUS_M,
                safety_half_height_m=AIRLINER_SAFETY_HALF_HEIGHT_M,
                squawk=f"24{10 + i}",
                epistemic_origin=ORIGIN_SYNTHETIC,
            )
        )

    if getattr(env, "_gebco_data", None) is not None or env.up_min < 15.0:
        vx, vy = 4.5, -5.8
        tracks.append(
            CivilianTrack(
                id="civ-ship-1",
                callsign="MV-ARABIAN-STAR",
                kind="commercial_vessel",
                source="synthetic/saudi-civil-corridor",
                start_enu=[round(env.east_max - 0.14 * span_e, 1), round(env.north_max - 0.18 * span_n, 1), round(max(0.0, env.up_min + 2.0), 1)],
                vel_enu=[vx, vy, 0.0],
                safety_radius_m=VESSEL_SAFETY_RADIUS_M,
                safety_half_height_m=VESSEL_SAFETY_HALF_HEIGHT_M,
                squawk="AIS-403110",
                epistemic_origin=ORIGIN_SYNTHETIC,
            )
        )

    return tracks


def tracks_from_world_context(
    env: EnvironmentModel,
    bundle: WorldContextBundle | None,
    *,
    duration_s: float = 120.0,
    seed: int = 20260417,
    n_airliners: int = 2,
    anchor_t_s: float = 0.0,
) -> tuple[list[CivilianTrack], int, int]:
    """Build civilian air & maritime tracks from a ``WorldContextBundle``.

    Returns ``(tracks, observed_count, synthetic_count)``.
    """
    if bundle is None or not bundle.enable_traffic:
        if bundle is not None and not bundle.enable_traffic:
            return [], 0, 0
        syn = synthesize_civilian_traffic(env, duration_s=duration_s, seed=seed, n_airliners=n_airliners)
        return syn, 0, len(syn)

    observed = [
        CivilianTrack.from_world_track(wt, anchor_t_s=anchor_t_s)
        for wt in bundle.traffic
        if not wt.on_ground
    ]
    obs_count = sum(1 for t in observed if t.epistemic_origin == ORIGIN_OBSERVED)
    syn_tracks: list[CivilianTrack] = []
    if len(observed) == 0 and bundle.blend_synthetic_fallback:
        syn_tracks = synthesize_civilian_traffic(env, duration_s=duration_s, seed=seed, n_airliners=n_airliners)
    return observed + syn_tracks, obs_count, len(syn_tracks)


def upsert_live_tracks(
    existing: list[CivilianTrack],
    bundle: WorldContextBundle,
    *,
    t_s: float,
) -> list[CivilianTrack]:
    """Merge live LVC world-context track updates into an active session's track list."""
    if not bundle.enable_traffic:
        return existing
    if not bundle.traffic:
        return existing
    by_id: dict[str, CivilianTrack] = {
        tr.id: tr for tr in existing if tr.epistemic_origin != ORIGIN_OBSERVED
    }
    for wt in bundle.traffic:
        if wt.on_ground:
            continue
        by_id[wt.id] = CivilianTrack.from_world_track(wt, anchor_t_s=t_s)
    # Drop synthetic fallback corridors once live observed aircraft arrive
    has_obs = any(tr.epistemic_origin == ORIGIN_OBSERVED for tr in by_id.values())
    if has_obs:
        return [tr for tr in by_id.values() if tr.epistemic_origin == ORIGIN_OBSERVED]
    return list(by_id.values())


def load_frozen_traffic(
    env: EnvironmentModel,
    *,
    duration_s: float = 120.0,
    seed: int = 20260417,
    try_live_api: bool = False,
    repo_root: Path | None = None,
    n_airliners: int = 2,
    world_context: WorldContextBundle | None = None,
) -> list[CivilianTrack]:
    """Load civilian traffic from a resolved ``WorldContextBundle`` or deterministic fallback."""
    if world_context is not None:
        tracks, _, _ = tracks_from_world_context(
            env, world_context, duration_s=duration_s, seed=seed, n_airliners=n_airliners
        )
        return tracks
    return synthesize_civilian_traffic(env, duration_s=duration_s, seed=seed, n_airliners=n_airliners)


def check_traffic_deconfliction(
    tracks: list[CivilianTrack],
    point_enu: np.ndarray | list[float],
    t_s: float,
    *,
    extra_buffer_m: float = 0.0,
    include_vessels: bool = True,
) -> dict[str, Any]:
    """Evaluate 3D cylindrical safety-volume clearance around an intercept/impact point.

    Covers both civilian airliners (including expanded dead-reckoning uncertainty cones
    during ADS-B reception gaps) and coastal commercial vessels.
    """
    candidates = [
        tr for tr in tracks
        if tr.kind == "civilian_airliner" or (include_vessels and tr.kind == "commercial_vessel")
    ]
    if not candidates:
        return {
            "safe": True,
            "warningLevel": "CLEAR",
            "minHorizontalSeparationM": None,
            "minVerticalSeparationM": None,
            "closestCallsign": None,
            "closestKind": None,
            "inReceptionGap": False,
            "violations": [],
        }

    p = np.asarray(point_enu, dtype=np.float64)
    violations: list[dict[str, Any]] = []
    best_dist = float("inf")
    best_horiz = float("inf")
    best_vert = float("inf")
    closest_cs: str | None = None
    closest_kind: str | None = None
    closest_in_gap = False

    for tr in candidates:
        cp = tr.position_at(t_s)
        dh = math.hypot(float(p[0] - cp[0]), float(p[1] - cp[1]))
        dv = abs(float(p[2] - cp[2]))
        d3 = math.hypot(dh, dv)
        in_gap, _, gap_reason = tr.gap_state_at(t_s)
        gap_unc = tr.gap_uncertainty_m(t_s)

        if d3 < best_dist:
            best_dist = d3
            best_horiz = dh
            best_vert = dv
            closest_cs = tr.callsign
            closest_kind = tr.kind
            closest_in_gap = in_gap

        rad = tr.safety_radius_m + extra_buffer_m + gap_unc
        hh = tr.safety_half_height_m + 0.2 * extra_buffer_m + (0.15 * gap_unc if in_gap else 0.0)
        if dh <= rad and dv <= hh:
            violations.append(
                {
                    "trackId": tr.id,
                    "callsign": tr.callsign,
                    "kind": tr.kind,
                    "epistemicOrigin": tr.epistemic_origin,
                    "tS": round(float(t_s), 2),
                    "horizontalSepM": round(dh, 1),
                    "verticalSepM": round(dv, 1),
                    "safetyRadiusM": round(rad, 1),
                    "safetyHalfHeightM": round(hh, 1),
                    "inReceptionGap": in_gap,
                    "gapReason": gap_reason or None,
                }
            )

    if violations:
        level = "HOLD_FIRE"
    elif best_horiz <= AIRLINER_SAFETY_RADIUS_M * 1.45 and best_vert <= AIRLINER_SAFETY_HALF_HEIGHT_M * 1.5:
        level = "ADVISORY"
    else:
        level = "CLEAR"

    return {
        "safe": len(violations) == 0,
        "warningLevel": level,
        "minHorizontalSeparationM": round(best_horiz, 1) if math.isfinite(best_horiz) else None,
        "minVerticalSeparationM": round(best_vert, 1) if math.isfinite(best_vert) else None,
        "closestCallsign": closest_cs,
        "closestKind": closest_kind,
        "inReceptionGap": closest_in_gap,
        "violations": violations,
    }


def check_airspace_deconfliction(
    tracks: list[CivilianTrack],
    point_enu: np.ndarray | list[float],
    t_s: float,
    *,
    extra_buffer_m: float = 0.0,
) -> dict[str, Any]:
    """Backward-compatible wrapper checking both civil airliners and coastal vessels."""
    return check_traffic_deconfliction(tracks, point_enu, t_s, extra_buffer_m=extra_buffer_m, include_vessels=True)
