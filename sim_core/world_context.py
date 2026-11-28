"""Canonical EMAD World-Context & LVC Bridge Contract (emad.world-context.v1).

Bridges admitted ``PUBLIC_EVIDENCE`` observations (OpenSky ADS-B aircraft,
AISStream commercial vessels, NOAA METAR/SPECI station weather, NASA FIRMS
thermal/smoke plumes, and EONET/USGS/GDACS disaster hazards) into immutable
``EXERCISE_INPUT`` / live ``EXERCISE_OBSERVATION`` context bundles across all
four simulation engines without mutating public evidence or promoting provider
identity claims into verified identities.

Every bridged item carries an explicit epistemic origin label:
  - ``observed_public_evidence``: directly retained provider observation
  - ``derived_from_observed``: physically blended/modeled from observed inputs
  - ``synthetic_authored``: deterministic offline/fallback corridor or profile
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
import datetime as dt
import hashlib
import json
import math
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from .environment import EnvironmentModel

SCHEMA_WORLD_CONTEXT = "emad.world-context.v1"

MODE_SYNTHETIC = "synthetic_baseline"
MODE_FROZEN = "frozen_snapshot"
MODE_HISTORICAL = "historical_time_machine"
MODE_LIVE_LVC = "live_lvc_stream"
VALID_WORLD_MODES = (MODE_SYNTHETIC, MODE_FROZEN, MODE_HISTORICAL, MODE_LIVE_LVC)

LENS_LATEST = "latest"
LENS_KNOWN_AT = "known_at"
LENS_EFFECTIVE_AT = "effective_at"
VALID_TEMPORAL_LENSES = (LENS_LATEST, LENS_KNOWN_AT, LENS_EFFECTIVE_AT)

ORIGIN_OBSERVED = "observed_public_evidence"
ORIGIN_DERIVED = "derived_from_observed"
ORIGIN_SYNTHETIC = "synthetic_authored"

HAZARD_SMOKE_PLUME = "thermal_smoke_plume"
HAZARD_FLOOD = "flood_closure"
HAZARD_SEISMIC = "seismic_disruption"
HAZARD_DISASTER = "disaster_alert"


def metar_wind_to_enu(wind_from_deg: float, speed_mps: float) -> tuple[float, float]:
    """Convert meteorological 'blowing FROM' direction (deg clockwise from N) to ENU (ve, vn)."""
    rad = math.radians(float(wind_from_deg))
    spd = max(0.0, float(speed_mps))
    # Wind blowing FROM north (0 deg) moves air SOUTH (vn = -spd).
    # Wind blowing FROM east (90 deg) moves air WEST (ve = -spd).
    return (-spd * math.sin(rad), -spd * math.cos(rad))


def statute_miles_to_km(miles: float) -> float:
    return round(max(0.2, min(40.0, float(miles) * 1.60934)), 2)


@dataclass(frozen=True)
class ReceptionGap:
    from_s: float
    to_s: float
    reason: str = "report_gap"  # report_gap | quarantined_report | window_edge_unknown | result_cap

    def to_dict(self) -> dict[str, Any]:
        return {
            "fromS": round(float(self.from_s), 2),
            "toS": round(float(self.to_s), 2),
            "reason": self.reason,
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "ReceptionGap":
        return cls(
            from_s=float(d.get("fromS", d.get("from_s", 0.0))),
            to_s=float(d.get("toS", d.get("to_s", 0.0))),
            reason=str(d.get("reason") or "report_gap"),
        )


@dataclass(frozen=True)
class WorldTrackSample:
    t_s: float
    lon: float
    lat: float
    alt_m: float
    speed_mps: float
    heading_deg: float
    on_ground: bool = False
    enu: list[float] | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "tS": round(float(self.t_s), 2),
            "lon": round(float(self.lon), 6),
            "lat": round(float(self.lat), 6),
            "altM": round(float(self.alt_m), 1),
            "speedMps": round(float(self.speed_mps), 2),
            "headingDeg": round(float(self.heading_deg), 1),
            "onGround": bool(self.on_ground),
        }
        if self.enu is not None:
            out["enu"] = [round(float(v), 1) for v in self.enu]
        return out


@dataclass(frozen=True)
class WorldTrafficTrack:
    id: str
    callsign: str
    kind: str  # civilian_airliner | commercial_vessel
    identity_claim: str = ""
    epistemic_origin: str = ORIGIN_OBSERVED
    source_id: str = ""
    attribution: str = ""
    affiliation: str = "unassessed"
    squawk: str = "2401"
    iff_cooperative: bool = True
    lon: float = 0.0
    lat: float = 0.0
    alt_m: float = 1200.0
    speed_mps: float = 160.0
    heading_deg: float = 90.0
    on_ground: bool = False
    observed_at: str = ""
    known_at: str = ""
    start_enu: list[float] | None = None
    vel_enu: list[float] | None = None
    samples: list[WorldTrackSample] = field(default_factory=list)
    gaps: list[ReceptionGap] = field(default_factory=list)
    evidence_ids: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "callsign": self.callsign,
            "kind": self.kind,
            "identityClaim": self.identity_claim,
            "epistemicOrigin": self.epistemic_origin,
            "sourceId": self.source_id,
            "attribution": self.attribution,
            "affiliation": self.affiliation,
            "squawk": self.squawk,
            "iffCooperative": self.iff_cooperative,
            "lon": round(float(self.lon), 6),
            "lat": round(float(self.lat), 6),
            "altM": round(float(self.alt_m), 1),
            "speedMps": round(float(self.speed_mps), 2),
            "headingDeg": round(float(self.heading_deg), 1),
            "onGround": bool(self.on_ground),
            "observedAt": self.observed_at,
            "knownAt": self.known_at,
            "startEnu": [round(float(v), 1) for v in self.start_enu] if self.start_enu else None,
            "velEnu": [round(float(v), 2) for v in self.vel_enu] if self.vel_enu else None,
            "samples": [s.to_dict() for s in self.samples],
            "gaps": [g.to_dict() for g in self.gaps],
            "evidenceIds": list(self.evidence_ids),
        }


@dataclass(frozen=True)
class WorldStationWeather:
    station_id: str
    lon: float
    lat: float
    raw_metar: str = ""
    temperature_c: float | None = None
    dewpoint_c: float | None = None
    wind_dir_deg: float | None = None
    variable_wind: bool = False
    wind_speed_mps: float | None = None
    wind_gust_mps: float | None = None
    wind_enu_mps: list[float] | None = None
    visibility_km: float | None = None
    visibility_lower_bound: bool = False
    altimeter_hpa: float | None = None
    observed_at: str = ""
    known_at: str = ""
    source_id: str = ""
    evidence_id: str = ""
    attribution: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "stationId": self.station_id,
            "lon": round(float(self.lon), 6),
            "lat": round(float(self.lat), 6),
            "rawMetar": self.raw_metar,
            "temperatureC": self.temperature_c,
            "dewpointC": self.dewpoint_c,
            "windDirDeg": self.wind_dir_deg,
            "variableWind": self.variable_wind,
            "windSpeedMps": self.wind_speed_mps,
            "windGustMps": self.wind_gust_mps,
            "windEnuMps": [round(float(v), 2) for v in self.wind_enu_mps] if self.wind_enu_mps else None,
            "visibilityKm": self.visibility_km,
            "visibilityLowerBound": self.visibility_lower_bound,
            "altimeterHPa": self.altimeter_hpa,
            "observedAt": self.observed_at,
            "knownAt": self.known_at,
            "sourceId": self.source_id,
            "evidenceId": self.evidence_id,
            "attribution": self.attribution,
        }


@dataclass(frozen=True)
class WorldWeatherState:
    epistemic_origin: str = ORIGIN_SYNTHETIC
    wind_enu_mps: list[float] | None = None  # [ve, vn, vu] surface IDW blend
    wind_speed_mps: float | None = None
    wind_gust_mps: float | None = None
    wind_gust_sigma_mps: float | None = None
    temperature_c: float | None = None
    altimeter_hpa: float | None = None
    visibility_km: float | None = None
    visibility_lower_bound: bool = False
    observed_at: str = ""
    known_at: str = ""
    attribution: str = ""
    stations: list[WorldStationWeather] = field(default_factory=list)

    @property
    def station_ids(self) -> list[str]:
        return [s.station_id for s in self.stations if s.station_id]

    @property
    def has_observed_wind(self) -> bool:
        return self.epistemic_origin == ORIGIN_OBSERVED and self.wind_enu_mps is not None

    @property
    def has_observed_visibility(self) -> bool:
        return self.epistemic_origin == ORIGIN_OBSERVED and self.visibility_km is not None

    def to_dict(self) -> dict[str, Any]:
        return {
            "epistemicOrigin": self.epistemic_origin,
            "stationIds": self.station_ids,
            "windEnuMps": [round(float(v), 2) for v in self.wind_enu_mps] if self.wind_enu_mps else None,
            "windSpeedMps": round(float(self.wind_speed_mps), 2) if self.wind_speed_mps is not None else None,
            "windGustMps": round(float(self.wind_gust_mps), 2) if self.wind_gust_mps is not None else None,
            "windGustSigmaMps": round(float(self.wind_gust_sigma_mps), 2) if self.wind_gust_sigma_mps is not None else None,
            "temperatureC": round(float(self.temperature_c), 2) if self.temperature_c is not None else None,
            "altimeterHPa": round(float(self.altimeter_hpa), 1) if self.altimeter_hpa is not None else None,
            "visibilityKm": round(float(self.visibility_km), 2) if self.visibility_km is not None else None,
            "visibilityLowerBound": bool(self.visibility_lower_bound),
            "observedAt": self.observed_at,
            "knownAt": self.known_at,
            "attribution": self.attribution,
            "stations": [s.to_dict() for s in self.stations],
        }


@dataclass(frozen=True)
class WorldHazardZone:
    id: str
    kind: str  # thermal_smoke_plume | flood_closure | seismic_disruption | disaster_alert
    title: str
    lon: float
    lat: float
    radius_m: float = 450.0
    center_enu: list[float] | None = None
    polygon_wgs84: list[list[float]] = field(default_factory=list)
    polygon_enu: list[list[float]] = field(default_factory=list)
    plume_top_agl_m: float = 650.0
    extinction_beta_km_inv: float = 2.8  # Beer-Lambert EO/IR extinction coefficient (km^-1)
    road_passable: bool = True
    road_speed_scale: float = 1.0
    severity: str = "nominal"
    evidence_id: str = ""
    source_id: str = ""
    observed_at: str = ""
    known_at: str = ""
    epistemic_origin: str = ORIGIN_OBSERVED
    attribution: str = ""

    @property
    def is_smoke_plume(self) -> bool:
        return self.kind == HAZARD_SMOKE_PLUME and self.extinction_beta_km_inv > 0.0 and self.radius_m > 1.0

    @property
    def blocks_roads(self) -> bool:
        return (not self.road_passable) or self.road_speed_scale < 0.99

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind,
            "title": self.title,
            "lon": round(float(self.lon), 6),
            "lat": round(float(self.lat), 6),
            "radiusM": round(float(self.radius_m), 1),
            "centerEnu": [round(float(v), 1) for v in self.center_enu] if self.center_enu else None,
            "polygonWgs84": self.polygon_wgs84,
            "polygonEnu": [[round(float(p[0]), 1), round(float(p[1]), 1)] for p in self.polygon_enu],
            "plumeTopAglM": round(float(self.plume_top_agl_m), 1),
            "extinctionBetaKmInv": round(float(self.extinction_beta_km_inv), 3),
            "roadPassable": bool(self.road_passable),
            "roadSpeedScale": round(float(self.road_speed_scale), 3),
            "severity": self.severity,
            "evidenceId": self.evidence_id,
            "sourceId": self.source_id,
            "observedAt": self.observed_at,
            "knownAt": self.known_at,
            "epistemicOrigin": self.epistemic_origin,
            "attribution": self.attribution,
        }


@dataclass(frozen=True)
class WorldContextBundle:
    schema: str = SCHEMA_WORLD_CONTEXT
    snapshot_id: str = ""
    mode: str = MODE_SYNTHETIC
    temporal_lens: str = LENS_LATEST
    environment_id: str = ""
    captured_at: str = ""
    window_from: str | None = None
    window_to: str | None = None
    as_of: str | None = None
    blend_synthetic_fallback: bool = True
    enable_traffic: bool = True
    enable_weather: bool = True
    enable_hazards: bool = True
    traffic: list[WorldTrafficTrack] = field(default_factory=list)
    weather: WorldWeatherState | None = None
    hazards: list[WorldHazardZone] = field(default_factory=list)
    omissions: list[dict[str, Any]] = field(default_factory=list)
    context_sha256: str = ""

    def smoke_plumes(self) -> list[WorldHazardZone]:
        if not self.enable_hazards:
            return []
        return [h for h in self.hazards if h.is_smoke_plume]

    def road_hazards(self) -> list[WorldHazardZone]:
        if not self.enable_hazards:
            return []
        return [h for h in self.hazards if h.blocks_roads]

    def provenance_summary(
        self,
        *,
        effective_traffic_observed: int | None = None,
        effective_traffic_synthetic: int | None = None,
        atmosphere_origin: str | None = None,
    ) -> dict[str, Any]:
        obs_tr = (
            effective_traffic_observed
            if effective_traffic_observed is not None
            else sum(1 for t in self.traffic if t.epistemic_origin == ORIGIN_OBSERVED)
        )
        syn_tr = (
            effective_traffic_synthetic
            if effective_traffic_synthetic is not None
            else sum(1 for t in self.traffic if t.epistemic_origin != ORIGIN_OBSERVED)
        )
        if obs_tr > 0 and syn_tr > 0:
            tr_origin = ORIGIN_DERIVED
        elif obs_tr > 0:
            tr_origin = ORIGIN_OBSERVED
        else:
            tr_origin = ORIGIN_SYNTHETIC

        w_origin = ORIGIN_SYNTHETIC
        w_stations: list[str] = []
        vis_km: float | None = None
        surf_spd: float | None = None
        if self.enable_weather and self.weather is not None:
            w_origin = self.weather.epistemic_origin
            if atmosphere_origin == "derived/metar+era5-blended":
                w_origin = ORIGIN_DERIVED
            w_stations = self.weather.station_ids
            vis_km = self.weather.visibility_km
            surf_spd = self.weather.wind_speed_mps
        elif atmosphere_origin and "era5" in atmosphere_origin and "synthetic" not in atmosphere_origin:
            w_origin = ORIGIN_DERIVED

        smoke_n = len(self.smoke_plumes())
        road_n = len(self.road_hazards())
        haz_obs = sum(1 for h in self.hazards if h.epistemic_origin == ORIGIN_OBSERVED) if self.enable_hazards else 0
        haz_origin = ORIGIN_OBSERVED if haz_obs > 0 else (ORIGIN_SYNTHETIC if self.hazards else ORIGIN_SYNTHETIC)

        def short_badge(origin: str) -> str:
            if origin == ORIGIN_OBSERVED:
                return "OBSERVED"
            if origin == ORIGIN_DERIVED:
                return "DERIVED"
            return "SYNTHETIC"

        badges = [
            {"layer": "traffic", "label": "Air & Sea Traffic", "badge": short_badge(tr_origin), "origin": tr_origin, "observed": obs_tr, "synthetic": syn_tr},
            {"layer": "weather", "label": "Atmosphere & METAR", "badge": short_badge(w_origin), "origin": w_origin, "stations": w_stations, "visibilityKm": vis_km, "windSpeedMps": surf_spd},
            {"layer": "hazards", "label": "Public Hazards", "badge": short_badge(haz_origin) if self.hazards else "NONE", "origin": haz_origin, "count": len(self.hazards) if self.enable_hazards else 0, "smokePlumes": smoke_n, "roadHazards": road_n},
        ]

        return {
            "schema": self.schema,
            "snapshotId": self.snapshot_id,
            "mode": self.mode,
            "temporalLens": self.temporal_lens,
            "environmentId": self.environment_id,
            "capturedAt": self.captured_at,
            "windowFrom": self.window_from,
            "windowTo": self.window_to,
            "asOf": self.as_of,
            "contextSha256": self.context_sha256,
            "trafficOrigin": tr_origin,
            "trafficObservedCount": obs_tr,
            "trafficSyntheticCount": syn_tr,
            "weatherOrigin": w_origin,
            "weatherStations": w_stations,
            "visibilityKm": vis_km,
            "surfaceWindMps": surf_spd,
            "hazardOrigin": haz_origin,
            "hazardCount": len(self.hazards) if self.enable_hazards else 0,
            "smokePlumeCount": smoke_n,
            "roadHazardCount": road_n,
            "omissions": list(self.omissions),
            "badges": badges,
        }

    def to_replay_dict(
        self,
        *,
        effective_traffic_observed: int | None = None,
        effective_traffic_synthetic: int | None = None,
        atmosphere_origin: str | None = None,
    ) -> dict[str, Any]:
        return {
            "schema": self.schema,
            "snapshotId": self.snapshot_id,
            "mode": self.mode,
            "temporalLens": self.temporal_lens,
            "capturedAt": self.captured_at,
            "windowFrom": self.window_from,
            "windowTo": self.window_to,
            "asOf": self.as_of,
            "contextSha256": self.context_sha256,
            "provenance": self.provenance_summary(
                effective_traffic_observed=effective_traffic_observed,
                effective_traffic_synthetic=effective_traffic_synthetic,
                atmosphere_origin=atmosphere_origin,
            ),
            "weather": self.weather.to_dict() if (self.enable_weather and self.weather) else None,
            "hazards": [h.to_dict() for h in self.hazards] if self.enable_hazards else [],
            "omissions": list(self.omissions),
        }

    def to_geojson(self) -> dict[str, Any]:
        """Build 2D MapLibre GeoJSON preview features for observed traffic, METAR stations, and hazards."""
        features: list[dict[str, Any]] = []
        if self.enable_traffic:
            for tr in self.traffic:
                features.append(
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": [round(tr.lon, 6), round(tr.lat, 6)]},
                        "properties": {
                            "simKind": "world-aircraft" if tr.kind == "civilian_airliner" else "world-vessel",
                            "id": tr.id,
                            "label": tr.callsign,
                            "kind": tr.kind,
                            "headingDeg": round(tr.heading_deg, 1),
                            "speedMps": round(tr.speed_mps, 1),
                            "altM": round(tr.alt_m, 0),
                            "epistemicOrigin": tr.epistemic_origin,
                            "gapCount": len(tr.gaps),
                        },
                    }
                )
        if self.enable_weather and self.weather:
            for st in self.weather.stations:
                features.append(
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": [round(st.lon, 6), round(st.lat, 6)]},
                        "properties": {
                            "simKind": "world-weather-station",
                            "id": st.station_id,
                            "label": f"METAR {st.station_id}",
                            "windSpeedMps": st.wind_speed_mps,
                            "windDirDeg": st.wind_dir_deg,
                            "visibilityKm": st.visibility_km,
                            "epistemicOrigin": ORIGIN_OBSERVED,
                        },
                    }
                )
        if self.enable_hazards:
            for hz in self.hazards:
                if len(hz.polygon_wgs84) >= 3:
                    ring = list(hz.polygon_wgs84)
                    if ring[0] != ring[-1]:
                        ring.append(ring[0])
                    geom: dict[str, Any] = {"type": "Polygon", "coordinates": [ring]}
                else:
                    geom = {"type": "Point", "coordinates": [round(hz.lon, 6), round(hz.lat, 6)]}
                features.append(
                    {
                        "type": "Feature",
                        "geometry": geom,
                        "properties": {
                            "simKind": "world-smoke-plume" if hz.is_smoke_plume else "world-hazard",
                            "id": hz.id,
                            "label": hz.title,
                            "hazardKind": hz.kind,
                            "radiusM": round(hz.radius_m, 0),
                            "epistemicOrigin": hz.epistemic_origin,
                        },
                    }
                )
        return {"type": "FeatureCollection", "features": features}

    @classmethod
    def synthetic_default(
        cls,
        *,
        environment_id: str = "",
        mode: str = MODE_SYNTHETIC,
        temporal_lens: str = LENS_LATEST,
        blend_synthetic_fallback: bool = True,
        omissions: list[dict[str, Any]] | None = None,
    ) -> "WorldContextBundle":
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        b = cls(
            schema=SCHEMA_WORLD_CONTEXT,
            mode=mode if mode in VALID_WORLD_MODES else MODE_SYNTHETIC,
            temporal_lens=temporal_lens if temporal_lens in VALID_TEMPORAL_LENSES else LENS_LATEST,
            environment_id=environment_id,
            captured_at=now,
            blend_synthetic_fallback=blend_synthetic_fallback,
            omissions=list(omissions or []),
        )
        return _with_hash(b)

    @classmethod
    def from_payload(
        cls,
        raw: dict[str, Any] | None,
        env: "EnvironmentModel",
        *,
        environment_id: str = "",
    ) -> "WorldContextBundle":
        """Parse either a Go-assembled ``worldContextBundle`` or a lightweight request dict and project to ENU."""
        if not raw or not isinstance(raw, dict):
            return cls.synthetic_default(environment_id=environment_id)

        # Unwrap nested {worldContextBundle: ...} or {worldContext: ...} if passed top-level payload
        if "worldContextBundle" in raw and isinstance(raw["worldContextBundle"], dict):
            doc = raw["worldContextBundle"]
        elif "worldContext" in raw and isinstance(raw["worldContext"], dict):
            doc = raw["worldContext"]
        else:
            doc = raw

        mode = str(doc.get("mode") or MODE_SYNTHETIC)
        if mode not in VALID_WORLD_MODES:
            mode = MODE_SYNTHETIC
        lens = str(doc.get("temporalLens") or doc.get("temporal_lens") or LENS_LATEST)
        if lens not in VALID_TEMPORAL_LENSES:
            lens = LENS_LATEST

        default_blend = mode != MODE_HISTORICAL
        blend = bool(doc.get("blendSyntheticFallback", doc.get("blend_synthetic_fallback", default_blend)))
        enable_traffic = bool(doc.get("enableTraffic", doc.get("enable_traffic", True)))
        enable_weather = bool(doc.get("enableWeather", doc.get("enable_weather", True)))
        enable_hazards = bool(doc.get("enableHazards", doc.get("enable_hazards", True)))

        # Project traffic tracks to local ENU
        tracks: list[WorldTrafficTrack] = []
        for idx, item in enumerate(doc.get("traffic") or []):
            if not isinstance(item, dict):
                continue
            tracks.append(_project_track(item, env, idx))

        # Parse weather state (station IDW blend)
        weather = _parse_weather(doc.get("weather"), env)

        # Project public hazards to local ENU
        hazards: list[WorldHazardZone] = []
        for idx, item in enumerate(doc.get("hazards") or []):
            if not isinstance(item, dict):
                continue
            hazards.append(_project_hazard(item, env, idx))

        omissions = [o for o in (doc.get("omissions") or []) if isinstance(o, dict)]
        captured = str(doc.get("capturedAt") or doc.get("captured_at") or dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"))
        bundle = cls(
            schema=str(doc.get("schema") or SCHEMA_WORLD_CONTEXT),
            snapshot_id=str(doc.get("snapshotId") or doc.get("snapshot_id") or ""),
            mode=mode,
            temporal_lens=lens,
            environment_id=str(doc.get("environmentId") or doc.get("environment_id") or environment_id),
            captured_at=captured,
            window_from=doc.get("windowFrom") or doc.get("window_from"),
            window_to=doc.get("windowTo") or doc.get("window_to"),
            as_of=doc.get("asOf") or doc.get("as_of"),
            blend_synthetic_fallback=blend,
            enable_traffic=enable_traffic,
            enable_weather=enable_weather,
            enable_hazards=enable_hazards,
            traffic=tracks,
            weather=weather,
            hazards=hazards,
            omissions=omissions,
            context_sha256=str(doc.get("contextSha256") or doc.get("context_sha256") or ""),
        )
        return _with_hash(bundle)


def _with_hash(b: WorldContextBundle) -> WorldContextBundle:
    if b.context_sha256:
        return b
    canonical = {
        "schema": b.schema,
        "mode": b.mode,
        "temporalLens": b.temporal_lens,
        "environmentId": b.environment_id,
        "windowFrom": b.window_from,
        "windowTo": b.window_to,
        "asOf": b.as_of,
        "traffic": [t.to_dict() for t in b.traffic],
        "weather": b.weather.to_dict() if b.weather else None,
        "hazards": [h.to_dict() for h in b.hazards],
    }
    digest = hashlib.sha256(json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
    return WorldContextBundle(
        schema=b.schema,
        snapshot_id=b.snapshot_id,
        mode=b.mode,
        temporal_lens=b.temporal_lens,
        environment_id=b.environment_id,
        captured_at=b.captured_at,
        window_from=b.window_from,
        window_to=b.window_to,
        as_of=b.as_of,
        blend_synthetic_fallback=b.blend_synthetic_fallback,
        enable_traffic=b.enable_traffic,
        enable_weather=b.enable_weather,
        enable_hazards=b.enable_hazards,
        traffic=b.traffic,
        weather=b.weather,
        hazards=b.hazards,
        omissions=b.omissions,
        context_sha256=digest,
    )


def _project_track(item: dict[str, Any], env: "EnvironmentModel", idx: int) -> WorldTrafficTrack:
    raw_kind = str(item.get("kind") or "civilian_airliner").lower()
    is_vessel = raw_kind in ("vessel", "commercial_vessel", "maritime", "ship", "sea")
    kind = "commercial_vessel" if is_vessel else "civilian_airliner"

    lon = float(item.get("lon", item.get("longitude", 0.0)))
    lat = float(item.get("lat", item.get("latitude", 0.0)))
    default_alt = max(2.0, float(env.up_min) + 2.0) if is_vessel else float(env.up_median) + 1250.0
    alt_val = item.get("altM", item.get("altitudeM"))
    alt_m = float(alt_val) if alt_val is not None else default_alt
    if is_vessel:
        alt_m = max(0.0, float(env.up_min) + 2.0)

    spd = float(item.get("speedMps") if item.get("speedMps") is not None else (6.0 if is_vessel else 165.0))
    hdg = float(item.get("headingDeg") if item.get("headingDeg") is not None else 90.0)
    hdg_rad = math.radians(hdg)

    raw_start = item.get("startEnu") or item.get("start_enu")
    if isinstance(raw_start, (list, tuple)) and len(raw_start) >= 3:
        start_enu = [float(raw_start[0]), float(raw_start[1]), float(raw_start[2])]
    else:
        pe, pn, pu = env.geodetic_to_enu(lon, lat, alt_m)
        start_enu = [round(pe, 1), round(pn, 1), round(pu, 1)]

    raw_vel = item.get("velEnu") or item.get("vel_enu")
    if isinstance(raw_vel, (list, tuple)) and len(raw_vel) >= 3:
        vel_enu = [float(raw_vel[0]), float(raw_vel[1]), float(raw_vel[2])]
    else:
        vel_enu = [round(math.sin(hdg_rad) * spd, 2), round(math.cos(hdg_rad) * spd, 2), 0.0]

    samples: list[WorldTrackSample] = []
    for s in item.get("samples") or []:
        if not isinstance(s, dict):
            continue
        slon = float(s.get("lon", lon))
        slat = float(s.get("lat", lat))
        salt = float(s.get("altM") if s.get("altM") is not None else alt_m)
        if is_vessel:
            salt = max(0.0, float(env.up_min) + 2.0)
        s_enu_raw = s.get("enu")
        if isinstance(s_enu_raw, (list, tuple)) and len(s_enu_raw) >= 3:
            s_enu = [float(s_enu_raw[0]), float(s_enu_raw[1]), float(s_enu_raw[2])]
        else:
            se, sn, su = env.geodetic_to_enu(slon, slat, salt)
            s_enu = [round(se, 1), round(sn, 1), round(su, 1)]
        samples.append(
            WorldTrackSample(
                t_s=float(s.get("tS", s.get("t_s", 0.0))),
                lon=slon,
                lat=slat,
                alt_m=salt,
                speed_mps=float(s.get("speedMps") if s.get("speedMps") is not None else spd),
                heading_deg=float(s.get("headingDeg") if s.get("headingDeg") is not None else hdg),
                on_ground=bool(s.get("onGround", False)),
                enu=s_enu,
            )
        )
    samples.sort(key=lambda x: x.t_s)

    gaps = [ReceptionGap.from_dict(g) for g in (item.get("gaps") or []) if isinstance(g, dict)]
    return WorldTrafficTrack(
        id=str(item.get("id") or f"world-trk-{idx + 1}"),
        callsign=str(item.get("callsign") or item.get("identityClaim") or f"CIV-{idx + 1}"),
        kind=kind,
        identity_claim=str(item.get("identityClaim") or item.get("identity_claim") or ""),
        epistemic_origin=str(item.get("epistemicOrigin") or item.get("epistemic_origin") or ORIGIN_OBSERVED),
        source_id=str(item.get("sourceId") or item.get("source_id") or ""),
        attribution=str(item.get("attribution") or ""),
        affiliation=str(item.get("affiliation") or "unassessed"),
        squawk=str(item.get("squawk") or ("AIS" if is_vessel else "2401")),
        iff_cooperative=bool(item.get("iffCooperative", True)),
        lon=lon,
        lat=lat,
        alt_m=alt_m,
        speed_mps=spd,
        heading_deg=hdg,
        on_ground=bool(item.get("onGround", False)),
        observed_at=str(item.get("observedAt") or ""),
        known_at=str(item.get("knownAt") or ""),
        start_enu=start_enu,
        vel_enu=vel_enu,
        samples=samples,
        gaps=gaps,
        evidence_ids=[str(e) for e in (item.get("evidenceIds") or [])],
    )


def _parse_weather(raw: Any, env: "EnvironmentModel") -> WorldWeatherState | None:
    if not raw or not isinstance(raw, dict):
        return None
    stations: list[WorldStationWeather] = []
    for st in raw.get("stations") or []:
        if not isinstance(st, dict):
            continue
        w_dir = st.get("windDirDeg", st.get("windDirectionDegrees"))
        w_spd = st.get("windSpeedMps")
        w_enu = st.get("windEnuMps")
        if w_enu is None and w_dir is not None and w_spd is not None and not bool(st.get("variableWind", False)):
            ve, vn = metar_wind_to_enu(float(w_dir), float(w_spd))
            w_enu = [round(ve, 2), round(vn, 2), 0.0]
        vis_km = st.get("visibilityKm")
        if vis_km is None and st.get("visibilityStatuteMiles") is not None:
            vis_km = statute_miles_to_km(float(st["visibilityStatuteMiles"]))
        stations.append(
            WorldStationWeather(
                station_id=str(st.get("stationId") or ""),
                lon=float(st.get("lon", 0.0)),
                lat=float(st.get("lat", 0.0)),
                raw_metar=str(st.get("rawMetar") or ""),
                temperature_c=float(st["temperatureC"]) if st.get("temperatureC") is not None else None,
                dewpoint_c=float(st["dewpointC"]) if st.get("dewpointC") is not None else None,
                wind_dir_deg=float(w_dir) if w_dir is not None else None,
                variable_wind=bool(st.get("variableWind", False)),
                wind_speed_mps=float(w_spd) if w_spd is not None else None,
                wind_gust_mps=float(st["windGustMps"]) if st.get("windGustMps") is not None else None,
                wind_enu_mps=[float(v) for v in w_enu] if isinstance(w_enu, (list, tuple)) and len(w_enu) >= 2 else None,
                visibility_km=float(vis_km) if vis_km is not None else None,
                visibility_lower_bound=bool(st.get("visibilityLowerBound", False)),
                altimeter_hpa=float(st["altimeterHPa"]) if st.get("altimeterHPa") is not None else None,
                observed_at=str(st.get("observedAt") or ""),
                known_at=str(st.get("knownAt") or ""),
                source_id=str(st.get("sourceId") or ""),
                evidence_id=str(st.get("evidenceId") or ""),
                attribution=str(st.get("attribution") or ""),
            )
        )

    wind_enu = raw.get("windEnuMps")
    wind_spd = raw.get("windSpeedMps")
    wind_gust = raw.get("windGustMps")
    temp_c = raw.get("temperatureC")
    altim = raw.get("altimeterHPa")
    vis_km = raw.get("visibilityKm")
    vis_lb = bool(raw.get("visibilityLowerBound", False))

    # IDW blend across stations if summary values not precomputed
    if stations and (wind_enu is None or vis_km is None or temp_c is None):
        cx = 0.5 * (env.east_min + env.east_max)
        cy = 0.5 * (env.north_min + env.north_max)
        clon, clat, _ = env.enu_to_geodetic(cx, cy, env.up_median)
        weights: list[float] = []
        for st in stations:
            d_deg = math.hypot(st.lon - clon, st.lat - clat)
            weights.append(1.0 / max(0.02, d_deg * d_deg))

        if wind_enu is None:
            we_num, wn_num, w_den = 0.0, 0.0, 0.0
            for st, w in zip(stations, weights):
                if st.wind_enu_mps is not None:
                    we_num += w * st.wind_enu_mps[0]
                    wn_num += w * st.wind_enu_mps[1]
                    w_den += w
            if w_den > 0.0:
                wind_enu = [round(we_num / w_den, 2), round(wn_num / w_den, 2), 0.0]
                if wind_spd is None:
                    wind_spd = round(math.hypot(wind_enu[0], wind_enu[1]), 2)
        if wind_gust is None:
            gusts = [st.wind_gust_mps for st in stations if st.wind_gust_mps is not None]
            if gusts:
                wind_gust = max(gusts)
        if temp_c is None:
            t_num, t_den = 0.0, 0.0
            for st, w in zip(stations, weights):
                if st.temperature_c is not None:
                    t_num += w * st.temperature_c
                    t_den += w
            if t_den > 0.0:
                temp_c = round(t_num / t_den, 2)
        if altim is None:
            p_num, p_den = 0.0, 0.0
            for st, w in zip(stations, weights):
                if st.altimeter_hpa is not None:
                    p_num += w * st.altimeter_hpa
                    p_den += w
            if p_den > 0.0:
                altim = round(p_num / p_den, 1)
        if vis_km is None:
            # Conservative: take closest/lowest station visibility
            vis_list = [(w, st.visibility_km, st.visibility_lower_bound) for st, w in zip(stations, weights) if st.visibility_km is not None]
            if vis_list:
                vis_km = min(v for _, v, _ in vis_list)
                vis_lb = all(lb for _, _, lb in vis_list)

    gust_sigma = raw.get("windGustSigmaMps")
    if gust_sigma is None and wind_gust is not None and wind_spd is not None:
        gust_sigma = round(max(1.5, min(12.0, float(wind_gust) - float(wind_spd) + 1.5)), 2)

    origin = str(raw.get("epistemicOrigin") or (ORIGIN_OBSERVED if stations else ORIGIN_SYNTHETIC))
    return WorldWeatherState(
        epistemic_origin=origin,
        wind_enu_mps=[float(wind_enu[0]), float(wind_enu[1]), float(wind_enu[2]) if len(wind_enu) > 2 else 0.0]
        if isinstance(wind_enu, (list, tuple)) and len(wind_enu) >= 2
        else None,
        wind_speed_mps=float(wind_spd) if wind_spd is not None else None,
        wind_gust_mps=float(wind_gust) if wind_gust is not None else None,
        wind_gust_sigma_mps=float(gust_sigma) if gust_sigma is not None else None,
        temperature_c=float(temp_c) if temp_c is not None else None,
        altimeter_hpa=float(altim) if altim is not None else None,
        visibility_km=float(vis_km) if vis_km is not None else None,
        visibility_lower_bound=vis_lb,
        observed_at=str(raw.get("observedAt") or (stations[0].observed_at if stations else "")),
        known_at=str(raw.get("knownAt") or (stations[0].known_at if stations else "")),
        attribution=str(raw.get("attribution") or (stations[0].attribution if stations else "")),
        stations=stations,
    )


def _project_hazard(item: dict[str, Any], env: "EnvironmentModel", idx: int) -> WorldHazardZone:
    kind = str(item.get("kind") or HAZARD_DISASTER)
    lon = float(item.get("lon", 0.0))
    lat = float(item.get("lat", 0.0))
    raw_center = item.get("centerEnu") or item.get("center_enu")
    if isinstance(raw_center, (list, tuple)) and len(raw_center) >= 2:
        ce = float(raw_center[0])
        cn = float(raw_center[1])
        cu = float(raw_center[2]) if len(raw_center) >= 3 else env.height_at(ce, cn, fallback=env.up_median)
        center_enu = [round(ce, 1), round(cn, 1), round(cu, 1)]
    else:
        ce, cn, _ = env.geodetic_to_enu(lon, lat, env.up_median)
        cu = env.height_at(ce, cn, fallback=env.up_median)
        center_enu = [round(ce, 1), round(cn, 1), round(cu, 1)]

    poly_wgs: list[list[float]] = []
    poly_enu: list[list[float]] = []
    raw_poly_enu = item.get("polygonEnu") or item.get("polygon_enu")
    raw_poly_wgs = item.get("polygonWgs84") or item.get("polygon_wgs84")
    if isinstance(raw_poly_wgs, list):
        for pt in raw_poly_wgs:
            if isinstance(pt, (list, tuple)) and len(pt) >= 2:
                plon, plat = float(pt[0]), float(pt[1])
                poly_wgs.append([round(plon, 6), round(plat, 6)])
                pe, pn, _ = env.geodetic_to_enu(plon, plat, env.up_median)
                poly_enu.append([round(pe, 1), round(pn, 1)])
    elif isinstance(raw_poly_enu, list):
        for pt in raw_poly_enu:
            if isinstance(pt, (list, tuple)) and len(pt) >= 2:
                pe, pn = float(pt[0]), float(pt[1])
                poly_enu.append([round(pe, 1), round(pn, 1)])
                plon, plat, _ = env.enu_to_geodetic(pe, pn, env.up_median)
                poly_wgs.append([round(plon, 6), round(plat, 6)])

    default_radius = 520.0 if kind == HAZARD_SMOKE_PLUME else (420.0 if kind == HAZARD_FLOOD else 350.0)
    default_ext = 2.8 if kind == HAZARD_SMOKE_PLUME else 0.0
    default_passable = kind == HAZARD_SMOKE_PLUME
    default_speed_scale = 0.75 if kind == HAZARD_SMOKE_PLUME else (0.0 if kind == HAZARD_FLOOD else 0.45)

    return WorldHazardZone(
        id=str(item.get("id") or f"hz-{idx + 1}"),
        kind=kind,
        title=str(item.get("title") or kind.replace("_", " ").title()),
        lon=lon,
        lat=lat,
        radius_m=max(25.0, float(item.get("radiusM", item.get("radius_m", default_radius)))),
        center_enu=center_enu,
        polygon_wgs84=poly_wgs,
        polygon_enu=poly_enu,
        plume_top_agl_m=max(0.0, float(item.get("plumeTopAglM", item.get("plume_top_agl_m", 750.0 if kind == HAZARD_SMOKE_PLUME else 0.0)))),
        extinction_beta_km_inv=max(0.0, float(item.get("extinctionBetaKmInv", item.get("extinction_beta_km_inv", default_ext)))),
        road_passable=bool(item.get("roadPassable", item.get("road_passable", default_passable))),
        road_speed_scale=max(0.0, min(1.0, float(item.get("roadSpeedScale", item.get("road_speed_scale", default_speed_scale))))),
        severity=str(item.get("severity") or "nominal"),
        evidence_id=str(item.get("evidenceId") or item.get("evidence_id") or ""),
        source_id=str(item.get("sourceId") or item.get("source_id") or ""),
        observed_at=str(item.get("observedAt") or ""),
        known_at=str(item.get("knownAt") or ""),
        epistemic_origin=str(item.get("epistemicOrigin") or ORIGIN_OBSERVED),
        attribution=str(item.get("attribution") or ""),
    )


def build_standalone_preview(
    env: "EnvironmentModel",
    environment_id: str,
    request: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Offline zero-Docker preview returned by sim_core hub when Go c4isr-server is not active."""
    req = request or {}
    mode = str(req.get("mode") or MODE_SYNTHETIC)
    lens = str(req.get("temporalLens") or LENS_LATEST)
    omissions: list[dict[str, Any]] = []
    if mode != MODE_SYNTHETIC:
        omissions.append(
            {
                "family": "public_evidence",
                "reason": "Standalone zero-Docker compute hub has no PostGIS PUBLIC_EVIDENCE connection; connect c4isr-server for live/historical OpenSky, AIS, METAR, and FIRMS ingestion.",
            }
        )
    bundle = WorldContextBundle.synthetic_default(
        environment_id=environment_id,
        mode=mode,
        temporal_lens=lens,
        blend_synthetic_fallback=bool(req.get("blendSyntheticFallback", mode != MODE_HISTORICAL)),
        omissions=omissions,
    )
    return {
        "bundle": {
            "schema": bundle.schema,
            "snapshotId": bundle.snapshot_id,
            "mode": bundle.mode,
            "temporalLens": bundle.temporal_lens,
            "environmentId": bundle.environment_id,
            "capturedAt": bundle.captured_at,
            "windowFrom": req.get("windowFrom"),
            "windowTo": req.get("windowTo"),
            "asOf": req.get("asOf"),
            "blendSyntheticFallback": bundle.blend_synthetic_fallback,
            "enableTraffic": bool(req.get("enableTraffic", True)),
            "enableWeather": bool(req.get("enableWeather", True)),
            "enableHazards": bool(req.get("enableHazards", True)),
            "traffic": [],
            "weather": None,
            "hazards": [],
            "omissions": omissions,
            "contextSha256": bundle.context_sha256,
        },
        "provenance": bundle.provenance_summary(),
        "overlay": bundle.to_geojson(),
        "gatewayConnected": False,
    }
