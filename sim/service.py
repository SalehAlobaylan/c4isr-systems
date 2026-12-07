"""Stateful local simulation service bridging EMAD's 2D Map UI and 3D Replay Viewer.

Provides:
- Automatic discovery of verified prepared EMAD environments (Riyadh observation
  pilot, owned fixture, etc.) with their companion terrain GLB and Sentinel-2
  optical imagery display files.
- In-memory caching of read-only ``EnvironmentModel`` instances so map-triggered
  simulations complete in ~1-2 seconds.
- Asynchronous run execution with live stage status, persisted run artifacts
  under ``tmp/sim-runs/<jobId>/``, and WGS84 GeoJSON result footprints for 2D
  map overlay alongside the dedicated 3D Three.js replay tab.
"""
from __future__ import annotations

from concurrent.futures import Executor
from dataclasses import dataclass
import datetime as dt
import json
import math
from pathlib import Path
import re
import secrets
import threading
from typing import Any

from sim_core.atmosphere import AtmosphereModel, load_cams_dust
from sim_core.cache import SharedBiomeCache
from sim_core.environment import EnvironmentModel
from sim_core.handoff import SensorNetworkStore
from sim_core.registry import BiomePreset, discover_biomes

from .contracts import (
    AtmosphereOverrideConfig,
    FIDELITY_KINEMATIC_3DOF,
    InterceptorSiteConfig,
    RadarConfig,
    SIM_ENGINE_VERSION,
    ScenarioSpec,
    ShrapnelConfig,
    ThreatConfig,
)
from .engine import compare_policies, run_simulation, save_run_bundle

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_RUNS_ROOT = REPO_ROOT / "tmp" / "sim-runs"

EnvironmentPreset = BiomePreset


def discover_presets(repo_root: Path = REPO_ROOT) -> list[BiomePreset]:
    """Discover all verified/staged biomes via the unified ``sim_core`` registry."""
    return discover_biomes(repo_root)


def _auto_template_for_env(preset: BiomePreset, env: EnvironmentModel) -> dict[str, Any]:
    """Synthesize a physically sensible default intercept scenario for any verified biome."""
    span_e = env.east_max - env.east_min
    span_n = env.north_max - env.north_min
    span = min(span_e, span_n)
    cx = 0.5 * (env.east_min + env.east_max)
    cy = 0.5 * (env.north_min + env.north_max)
    # Place protected site in NE quadrant, ingress from SW across urban/terrain relief
    pe = cx + 0.25 * span_e
    pn = cy + 0.25 * span_n
    se = cx - 0.38 * span_e
    sn = cy - 0.38 * span_n
    re_ = pe - 0.08 * span_e
    rn_ = pn - 0.08 * span_n
    le = pe - 0.04 * span_e
    ln_ = pn - 0.04 * span_n
    max_rng = round(max(6500.0, min(14500.0, span * 0.95)), 0)
    speed = 110.0 if span > 14000 else 72.0
    path_len = math.hypot(pe - se, pn - sn)
    return {
        "schema": "emad.sim-scenario.v1",
        "scenarioId": f"{preset.id}-intercept-v1",
        "title": f"{preset.title.split('(')[0].strip()}: Intercept & Shrapnel Exposure",
        "description": preset.description,
        "environmentPackage": str(preset.package_path),
        "expectedManifestSha256": preset.expected_manifest_sha256,
        "weatherFieldPath": str(preset.weather_field_path) if preset.weather_field_path else None,
        "seed": 20261125,
        "durationS": round(min(280.0, max(110.0, path_len / speed + 35.0)), 1),
        "dtS": 0.1,
        "derivedBuildingHeightM": 11.0,
        "roadExposureBufferM": 14.0,
        "policy": "earliest",
        "protectedZoneCenterEnu": [round(pe, 1), round(pn, 1)],
        "protectedZoneRadiusM": round(min(900.0, max(450.0, span * 0.08)), 0),
        "safeWindowPreviewFragments": 56,
        "safeWindowHorizonS": 45.0,
        "safeWindowStepS": 2.0,
        "safeWindowBuildingWeight": 5.0,
        "safeWindowRoadWeight": 2.0,
        "safeWindowProtectedZoneWeight": 12.0,
        "atmosphere": {
            "valid_time": None,
            "known_at": None,
            "wind_scale": 1.0,
            "wind_add_enu_mps": [0.0, 0.0, 0.0],
            "boundary_layer_alpha": 0.16,
        },
        "threat": {
            "id": f"threat-{preset.id}-01",
            "kind": "cruise_missile" if span > 14000 else "one_way_uav",
            "waypoints_enu": [
                [round(se, 1), round(sn, 1), 65.0],
                [round(cx - 0.12 * span_e, 1), round(cy - 0.10 * span_n, 1), 110.0],
                [round(cx + 0.08 * span_e, 1), round(cy + 0.08 * span_n, 1), 165.0],
                [round(pe, 1), round(pn, 1), 120.0],
            ],
            "altitude_mode": "agl",
            "speed_mps": 220.0 if span > 14000 else speed,
            "rcs_m2": 0.25,
            "spawn_s": 0.0,
            "mass_kg": 48.0,
        },
        "radar": {
            "id": f"radar-{preset.id}-01",
            "position_enu": [round(re_, 1), round(rn_, 1), 16.0],
            "max_range_m": max_rng,
            "min_elevation_deg": -2.0,
            "max_elevation_deg": 75.0,
            "period_s": 0.5,
            "delay_s": 0.35,
            "range_noise_m": 18.0,
            "azimuth_noise_deg": 0.45,
            "elevation_noise_deg": 0.55,
            "base_detection_prob": 0.94,
            "dropout_every": 0,
            "include_buildings_in_los": True,
        },
        "interceptorSite": {
            "id": f"launcher-{preset.id}-01",
            "position_enu": [round(le, 1), round(ln_, 1), 8.0],
            "speed_mps": 380.0 if span > 14000 else 295.0,
            "max_accel_mps2": 145.0,
            "min_range_m": 400.0,
            "max_range_m": round(max_rng * 0.9, 0),
            "launch_delay_s": 1.0,
            "proximity_fuze_m": 18.0,
            "protected_radius_m": round(min(900.0, max(450.0, span * 0.08)), 0),
        },
        "shrapnel": {
            "fragment_count": 220,
            "burst_speed_min_mps": 35.0,
            "burst_speed_max_mps": 160.0,
            "momentum_retention": 0.55,
            "drag_param_min": 0.0025,
            "drag_param_max": 0.065,
            "dt_s": 0.1,
            "max_flight_s": 180.0,
        },
    }


def _ellipse_ring_wgs84(
    env: EnvironmentModel,
    center_e: float,
    center_n: float,
    semi_major_m: float,
    semi_minor_m: float,
    angle_deg: float,
    n_pts: int = 48,
) -> list[list[float]]:
    ang = math.radians(angle_deg)
    ca, sa = math.cos(ang), math.sin(ang)
    ring: list[list[float]] = []
    for i in range(n_pts + 1):
        th = (i / n_pts) * 2.0 * math.pi
        lx = semi_major_m * math.cos(th)
        ly = semi_minor_m * math.sin(th)
        e = center_e + lx * ca - ly * sa
        n = center_n + lx * sa + ly * ca
        lon, lat, _ = env.enu_to_geodetic(e, n, env.up_median)
        ring.append([round(lon, 6), round(lat, 6)])
    return ring


def _build_result_geojson(env: EnvironmentModel, runs: list[dict[str, Any]]) -> dict[str, Any]:
    """Convert run intercepts and 90% shrapnel dispersion ellipses to WGS84 GeoJSON for 2D map display."""
    features: list[dict[str, Any]] = []
    for run in runs:
        ev = run["evaluation"]
        policy = ev["policy"]
        intr = ev["interception"]
        fp = ev.get("shrapnelFootprint")
        exp = ev.get("shrapnelExposure")
        if intr.get("intercepted") and intr.get("interceptEnu"):
            ie, in_, iu = intr["interceptEnu"]
            lon, lat, _ = env.enu_to_geodetic(ie, in_, iu)
            features.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [round(lon, 6), round(lat, 6)]},
                    "properties": {
                        "simKind": f"result-intercept-{policy}",
                        "policy": policy,
                        "label": f"{policy} intercept (t={intr['interceptTimeS']}s)",
                    },
                }
            )
        if fp:
            ce, cn, _ = fp["centroidEnu"]
            ring = _ellipse_ring_wgs84(
                env,
                ce,
                cn,
                float(fp["ellipse90SemiMajorM"]),
                float(fp["ellipse90SemiMinorM"]),
                float(fp["ellipseAngleDeg"]),
            )
            features.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Polygon", "coordinates": [ring]},
                    "properties": {
                        "simKind": f"result-ellipse-{policy}",
                        "policy": policy,
                        "buildingHits": exp.get("buildingHits") if exp else None,
                        "roadHits": exp.get("roadHits") if exp else None,
                        "urbanExposureFraction": exp.get("urbanExposureFraction") if exp else None,
                    },
                }
            )
    return {"type": "FeatureCollection", "features": features}


class SimulationService:
    """In-process simulation manager with environment caching and async job tracking."""

    def __init__(
        self,
        *,
        repo_root: Path = REPO_ROOT,
        runs_root: Path = DEFAULT_RUNS_ROOT,
        public_origin: str = "http://127.0.0.1:8765",
        biome_cache: SharedBiomeCache | None = None,
        network_store: SensorNetworkStore | None = None,
        compute_executor: Executor | None = None,
        viewer_path_prefix: str = "",
    ) -> None:
        self.repo_root = Path(repo_root).resolve()
        self.runs_root = Path(runs_root).resolve()
        self.runs_root.mkdir(parents=True, exist_ok=True)
        self.public_origin = public_origin.rstrip("/")
        self.viewer_path_prefix = viewer_path_prefix.rstrip("/")

        self._biome_cache = biome_cache or SharedBiomeCache(self.repo_root)
        self._presets: dict[str, BiomePreset] = self._biome_cache.presets
        self._network_store = network_store or SensorNetworkStore(self.repo_root / "tmp" / "shared-layouts")
        self._compute_executor = compute_executor
        self._jobs_lock = threading.Lock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._cancel_flags: dict[str, threading.Event] = {}
        self._load_existing_runs()

    def _viewer_url(self, job_id: str) -> str:
        prefix = f"{self.viewer_path_prefix}/" if self.viewer_path_prefix else "/"
        return f"{self.public_origin}{prefix}?run={job_id}"

    def _load_existing_runs(self) -> None:
        """Reload persisted run metadata from disk so history survives server restarts."""
        if not self.runs_root.is_dir():
            return
        for meta_path in sorted(self.runs_root.glob("*/job.json")):
            try:
                rec = json.loads(meta_path.read_text(encoding="utf-8"))
                job_id = str(rec["jobId"])
                if rec.get("status") == "running":
                    rec["status"] = "interrupted"
                    rec["stage"] = "Server restarted before run completed"
                rec["viewerUrl"] = self._viewer_url(job_id)
                self._jobs[job_id] = rec
            except Exception:
                continue

    def _load_template(self, preset: BiomePreset, env: EnvironmentModel) -> dict[str, Any]:
        if preset.scenario_template_path and preset.scenario_template_path.is_file():
            return json.loads(preset.scenario_template_path.read_text(encoding="utf-8"))
        return _auto_template_for_env(preset, env)

    def _get_env(self, env_id: str) -> tuple[BiomePreset, EnvironmentModel]:
        return self._biome_cache.get_env(env_id)

    def _preset_summary(self, preset: BiomePreset) -> dict[str, Any]:
        _, env = self._get_env(preset.id)
        tpl = self._load_template(preset, env)
        spec = ScenarioSpec.from_dict(tpl)
        atm = AtmosphereModel.load(
            env,
            external_path=preset.weather_field_path,
            override=spec.atmosphere,
            cams_dust_path=preset.cams_dust_path,
        )

        # Exact WGS84 bounding box from ENU bounds
        corners_enu = [
            (env.east_min, env.north_min),
            (env.east_max, env.north_min),
            (env.east_max, env.north_max),
            (env.east_min, env.north_max),
        ]
        lons, lats = [], []
        for ce, cn in corners_enu:
            lon, lat, _ = env.enu_to_geodetic(ce, cn, env.up_median)
            lons.append(lon)
            lats.append(lat)
        bounds_wgs84 = [round(min(lons), 6), round(min(lats), 6), round(max(lons), 6), round(max(lats), 6)]

        def enu_pt_to_wgs84(pt: list[float]) -> list[float]:
            lon, lat, _ = env.enu_to_geodetic(float(pt[0]), float(pt[1]), env.up_median)
            return [round(lon, 6), round(lat, 6), round(float(pt[2]), 1)]

        prot_center = spec.protected_zone_center_enu or [spec.threat.waypoints_enu[-1][0], spec.threat.waypoints_enu[-1][1]]
        prot_lon, prot_lat, _ = env.enu_to_geodetic(float(prot_center[0]), float(prot_center[1]), env.up_median)
        rad_lon, rad_lat, rad_agl = enu_pt_to_wgs84(spec.radar.position_enu)
        lau_lon, lau_lat, lau_agl = enu_pt_to_wgs84(spec.interceptor_site.position_enu)

        return {
            "id": preset.id,
            "title": preset.title,
            "biome": preset.biome,
            "description": preset.description,
            "manifestSha256": env.manifest_sha256,
            "profileId": env.manifest.get("profileId"),
            "buildingCount": len(env.buildings),
            "roadCount": len(env.roads),
            "enrichment": env.metadata().get("enrichment"),
            "hasGlb": bool(preset.glb_path and preset.glb_path.is_file()),
            "hasImagery": bool(preset.imagery_path and preset.imagery_path.is_file()),
            "boundsWgs84": bounds_wgs84,
            "origin": list(env.origin),
            "weather": {
                "edition": atm.document.get("edition"),
                "validTime": atm.valid_time,
                "profileAtOrigin": atm.profile_summary(0.0, 0.0),
            },
            "defaults": {
                "title": spec.title,
                "mode": "compare",
                "seed": spec.seed,
                "durationS": spec.duration_s,
                "enableCivilianTraffic": True,
                "radar": {
                    "lon": rad_lon,
                    "lat": rad_lat,
                    "heightAglM": rad_agl,
                    "maxRangeM": spec.radar.max_range_m,
                    "includeBuildingsInLos": spec.radar.include_buildings_in_los,
                },
                "launcher": {
                    "lon": lau_lon,
                    "lat": lau_lat,
                    "heightAglM": lau_agl,
                    "speedMps": spec.interceptor_site.speed_mps,
                    "maxRangeM": spec.interceptor_site.max_range_m,
                },
                "protectedZone": {
                    "lon": round(prot_lon, 6),
                    "lat": round(prot_lat, 6),
                    "radiusM": spec.protected_zone_radius_m,
                },
                "threat": {
                    "kind": spec.threat.kind,
                    "speedMps": spec.threat.speed_mps,
                    "rcsM2": spec.threat.rcs_m2,
                    "ballisticApogeeM": spec.threat.ballistic_apogee_m,
                    "waypoints": [enu_pt_to_wgs84(wp) for wp in spec.threat.waypoints_enu],
                },
                "shrapnel": {
                    "fragmentCount": spec.shrapnel.fragment_count,
                },
                "atmosphere": {
                    "windScale": spec.atmosphere.wind_scale,
                    "windAddEnuMps": list(spec.atmosphere.wind_add_enu_mps),
                },
            },
        }

    def list_environments(self) -> list[dict[str, Any]]:
        return [self._preset_summary(p) for p in self._presets.values()]

    def list_sensor_networks(self, environment_id: str | None = None) -> list[dict[str, Any]]:
        return self._network_store.list(environment_id=environment_id)

    def health(self) -> dict[str, Any]:
        with self._jobs_lock:
            running = sum(1 for j in self._jobs.values() if j.get("status") == "running")
            total = len(self._jobs)
        return {
            "status": "ok",
            "engineVersion": SIM_ENGINE_VERSION,
            "fidelityProfile": FIDELITY_KINEMATIC_3DOF,
            "viewerOrigin": f"{self.public_origin}{self.viewer_path_prefix}",
            "environmentCount": len(self._presets),
            "runningJobs": running,
            "totalRuns": total,
        }

    def list_runs(self) -> list[dict[str, Any]]:
        with self._jobs_lock:
            items = list(self._jobs.values())
        items.sort(key=lambda x: str(x.get("createdAt", "")), reverse=True)
        return items[:30]

    def get_run(self, job_id: str) -> dict[str, Any] | None:
        with self._jobs_lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return None
            out = dict(rec)
            out["viewerUrl"] = self._viewer_url(job_id)
            return out

    def cancel_run(self, job_id: str) -> dict[str, Any] | None:
        with self._jobs_lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return None
            flag = self._cancel_flags.get(job_id)
            if flag is not None:
                flag.set()
            if rec.get("status") in ("running", "queued"):
                rec["status"] = "cancelled"
                rec["stage"] = "Cancelled by operator"
                rec["completedAt"] = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
            out = dict(rec)
            out["viewerUrl"] = self._viewer_url(job_id)
        run_dir = self.runs_root / job_id
        if run_dir.is_dir():
            (run_dir / "job.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
        return out

    def run_assets(self, job_id: str) -> tuple[Path, Path | None, Path | None] | None:
        rec = self.get_run(job_id)
        if rec is None:
            return None
        run_dir = self.runs_root / job_id
        preset = self._presets.get(str(rec.get("environmentId", "")))
        glb = preset.glb_path if (preset and preset.glb_path and preset.glb_path.is_file()) else None
        imagery = preset.imagery_path if (preset and preset.imagery_path and preset.imagery_path.is_file()) else None
        return run_dir, glb, imagery

    def run_buildings_binary(self, job_id: str, *, max_buildings: int = 50_000) -> bytes | None:
        rec = self.get_run(job_id)
        if rec is None:
            return None
        env_id = str(rec.get("environmentId", ""))
        if env_id not in self._presets:
            return None
        _, env = self._get_env(env_id)
        return env.export_buildings_binary(max_buildings=max_buildings)

    def _build_spec_from_request(self, payload: dict[str, Any]) -> tuple[BiomePreset, EnvironmentModel, ScenarioSpec, str]:
        env_id = str(payload.get("environmentId") or next(iter(self._presets)))
        preset, env = self._get_env(env_id)
        tpl = self._load_template(preset, env)
        base = ScenarioSpec.from_dict(tpl)

        # Optional: import primary radar from a saved sensor_coverage network handoff!
        net_id = payload.get("sensorNetworkId")
        if net_id:
            net = self._network_store.get(str(net_id))
            if net and net.get("sensors"):
                radars = [s for s in net["sensors"] if s.get("type") == "radar"]
                chosen = radars[0] if radars else net["sensors"][0]
                if payload.get("forceNetworkImport") or not (payload.get("radar") or {}).get("lon"):
                    payload = {
                        **payload,
                        "radar": {
                            **(payload.get("radar") or {}),
                            "lon": chosen["lon"],
                            "lat": chosen["lat"],
                            "heightAglM": chosen.get("mastAglM", 15.0),
                            "maxRangeM": chosen.get("maxRangeM", 9000.0),
                        },
                    }

        def to_enu_xy(lon: float, lat: float, label: str) -> tuple[float, float]:
            e, n, _ = env.geodetic_to_enu(float(lon), float(lat), env.up_median)
            pad = 250.0
            if not (
                env.east_min - pad <= e <= env.east_max + pad
                and env.north_min - pad <= n <= env.north_max + pad
            ):
                raise ValueError(
                    f"{label} ({lon:.5f}, {lat:.5f}) lies outside the verified {preset.id} environment bounds."
                )
            return round(e, 2), round(n, 2)

        radar_in = payload.get("radar") or {}
        launcher_in = payload.get("launcher") or {}
        prot_in = payload.get("protectedZone") or {}
        threat_in = payload.get("threat") or {}
        shrap_in = payload.get("shrapnel") or {}
        atm_in = payload.get("atmosphere") or {}

        if "lon" in radar_in and "lat" in radar_in:
            re, rn = to_enu_xy(radar_in["lon"], radar_in["lat"], "Radar site")
            radar_pos = [re, rn, max(2.0, min(200.0, float(radar_in.get("heightAglM", base.radar.position_enu[2]))))]
        else:
            radar_pos = list(base.radar.position_enu)

        if "lon" in launcher_in and "lat" in launcher_in:
            le, ln = to_enu_xy(launcher_in["lon"], launcher_in["lat"], "Launcher site")
            launcher_pos = [le, ln, max(2.0, min(100.0, float(launcher_in.get("heightAglM", base.interceptor_site.position_enu[2]))))]
        else:
            launcher_pos = list(base.interceptor_site.position_enu)

        if "lon" in prot_in and "lat" in prot_in:
            pe, pn = to_enu_xy(prot_in["lon"], prot_in["lat"], "Protected zone")
            prot_center = [pe, pn]
        else:
            prot_center = list(base.protected_zone_center_enu) if base.protected_zone_center_enu else None
        prot_radius = max(100.0, min(2500.0, float(prot_in.get("radiusM", base.protected_zone_radius_m))))

        raw_wps = threat_in.get("waypoints")
        if raw_wps is not None:
            if not isinstance(raw_wps, list) or len(raw_wps) < 2:
                raise ValueError("Threat flight path requires at least 2 waypoints inside the environment.")
            wps_enu = []
            for idx, wp in enumerate(raw_wps):
                we, wn = to_enu_xy(wp[0], wp[1], f"Threat waypoint {idx + 1}")
                wagl = max(15.0, min(3000.0, float(wp[2]) if len(wp) > 2 else 120.0))
                wps_enu.append([we, wn, round(wagl, 1)])
        else:
            wps_enu = [list(w) for w in base.threat.waypoints_enu]

        speed_mps = max(20.0, min(650.0, float(threat_in.get("speedMps", base.threat.speed_mps))))
        rcs_m2 = max(0.01, min(20.0, float(threat_in.get("rcsM2", base.threat.rcs_m2))))
        ballistic_apogee_m = max(300.0, min(5000.0, float(threat_in.get("ballisticApogeeM", base.threat.ballistic_apogee_m))))
        frag_count = max(24, min(500, int(shrap_in.get("fragmentCount", base.shrapnel.fragment_count))))
        seed = int(payload.get("seed", base.seed))
        mode = str(payload.get("mode", "compare"))
        if mode not in ("compare", "earliest", "safe_window"):
            raise ValueError(f"Unsupported simulation mode: {mode}")

        wind_scale = max(0.0, min(8.0, float(atm_in.get("windScale", base.atmosphere.wind_scale))))
        wind_add_raw = atm_in.get("windAddEnuMps", base.atmosphere.wind_add_enu_mps)
        wind_add = [
            max(-50.0, min(50.0, float(wind_add_raw[0]))),
            max(-50.0, min(50.0, float(wind_add_raw[1]))),
            max(-15.0, min(15.0, float(wind_add_raw[2]) if len(wind_add_raw) > 2 else 0.0)),
        ]

        # Estimate total flight duration automatically so longer custom paths don't get cut off
        total_path_m = sum(
            math.hypot(wps_enu[i + 1][0] - wps_enu[i][0], wps_enu[i + 1][1] - wps_enu[i][1])
            for i in range(len(wps_enu) - 1)
        )
        auto_duration = max(base.duration_s, (total_path_m / speed_mps) + 20.0)
        duration_s = min(300.0, round(float(payload.get("durationS", auto_duration)), 1))

        spec = ScenarioSpec(
            scenario_id=str(payload.get("scenarioId") or f"{preset.id}-map-setup"),
            title=str(payload.get("title") or preset.title),
            description=base.description,
            environment_package=str(preset.package_path),
            expected_manifest_sha256=preset.expected_manifest_sha256,
            weather_field_path=str(preset.weather_field_path) if preset.weather_field_path else None,
            seed=seed,
            duration_s=duration_s,
            dt_s=base.dt_s,
            derived_building_height_m=base.derived_building_height_m,
            road_exposure_buffer_m=base.road_exposure_buffer_m,
            threat=ThreatConfig(
                id=base.threat.id,
                kind=str(threat_in.get("kind", base.threat.kind)),
                waypoints_enu=wps_enu,
                altitude_mode="agl",
                speed_mps=speed_mps,
                rcs_m2=rcs_m2,
                spawn_s=0.0,
                mass_kg=base.threat.mass_kg,
                ballistic_apogee_m=ballistic_apogee_m,
            ),
            radar=RadarConfig(
                id=base.radar.id,
                position_enu=radar_pos,
                max_range_m=max(500.0, min(15000.0, float(radar_in.get("maxRangeM", base.radar.max_range_m)))),
                min_elevation_deg=base.radar.min_elevation_deg,
                max_elevation_deg=base.radar.max_elevation_deg,
                period_s=base.radar.period_s,
                delay_s=base.radar.delay_s,
                range_noise_m=base.radar.range_noise_m,
                azimuth_noise_deg=base.radar.azimuth_noise_deg,
                elevation_noise_deg=base.radar.elevation_noise_deg,
                base_detection_prob=base.radar.base_detection_prob,
                dropout_every=base.radar.dropout_every,
                include_buildings_in_los=bool(
                    radar_in.get("includeBuildingsInLos", base.radar.include_buildings_in_los)
                ),
            ),
            interceptor_site=InterceptorSiteConfig(
                id=base.interceptor_site.id,
                position_enu=launcher_pos,
                speed_mps=max(80.0, min(900.0, float(launcher_in.get("speedMps", base.interceptor_site.speed_mps)))),
                max_accel_mps2=base.interceptor_site.max_accel_mps2,
                min_range_m=base.interceptor_site.min_range_m,
                max_range_m=max(
                    600.0, min(15000.0, float(launcher_in.get("maxRangeM", base.interceptor_site.max_range_m)))
                ),
                launch_delay_s=base.interceptor_site.launch_delay_s,
                proximity_fuze_m=base.interceptor_site.proximity_fuze_m,
                protected_radius_m=prot_radius,
            ),
            shrapnel=ShrapnelConfig(
                fragment_count=frag_count,
                burst_speed_min_mps=base.shrapnel.burst_speed_min_mps,
                burst_speed_max_mps=base.shrapnel.burst_speed_max_mps,
                momentum_retention=base.shrapnel.momentum_retention,
                drag_param_min=base.shrapnel.drag_param_min,
                drag_param_max=base.shrapnel.drag_param_max,
                dt_s=base.shrapnel.dt_s,
                max_flight_s=base.shrapnel.max_flight_s,
            ),
            atmosphere=AtmosphereOverrideConfig(
                valid_time=base.atmosphere.valid_time,
                known_at=base.atmosphere.known_at,
                wind_scale=wind_scale,
                wind_add_enu_mps=wind_add,
                boundary_layer_alpha=base.atmosphere.boundary_layer_alpha,
            ),
            protected_zone_center_enu=prot_center,
            protected_zone_radius_m=prot_radius,
            policy="earliest" if mode == "compare" else mode,
            safe_window_preview_fragments=base.safe_window_preview_fragments,
            safe_window_horizon_s=base.safe_window_horizon_s,
            safe_window_step_s=base.safe_window_step_s,
            safe_window_building_weight=base.safe_window_building_weight,
            safe_window_road_weight=base.safe_window_road_weight,
            safe_window_protected_zone_weight=base.safe_window_protected_zone_weight,
            enable_civilian_traffic=bool(payload.get("enableCivilianTraffic", True)),
        )
        return preset, env, spec, mode

    def start_run(self, payload: dict[str, Any], *, sync: bool = False) -> dict[str, Any]:
        """Validate setup, register job, and execute asynchronously (or synchronously in tests)."""
        preset, env, spec, mode = self._build_spec_from_request(payload)
        requested_id = payload.get("jobId")
        if requested_id is not None:
            requested_str = str(requested_id)
            if not re.fullmatch(r"simjob_[a-f0-9]{12}", requested_str):
                raise ValueError("Invalid jobId format")
            with self._jobs_lock:
                if requested_str in self._jobs:
                    raise ValueError(f"Duplicate jobId: {requested_str}")
            job_id = requested_str
        else:
            job_id = "simjob_" + secrets.token_hex(6)
        now_iso = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
        run_dir = self.runs_root / job_id
        run_dir.mkdir(parents=True, exist_ok=True)

        record: dict[str, Any] = {
            "jobId": job_id,
            "environmentId": preset.id,
            "environmentTitle": preset.title,
            "title": spec.title,
            "mode": mode,
            "seed": spec.seed,
            "status": "running",
            "stage": "1/4 Loading ERA5 wind field & threat trajectory…",
            "createdAt": now_iso,
            "completedAt": None,
            "viewerUrl": self._viewer_url(job_id),
            "hasGlb": bool(preset.glb_path and preset.glb_path.is_file()),
            "hasImagery": bool(preset.imagery_path and preset.imagery_path.is_file()),
            "error": None,
            "comparison": None,
            "summary": None,
            "resultOverlay": None,
        }
        cancel_ev = threading.Event()
        with self._jobs_lock:
            self._jobs[job_id] = record
            self._cancel_flags[job_id] = cancel_ev
        (run_dir / "job.json").write_text(json.dumps(record, indent=2), encoding="utf-8")

        def execute() -> None:
            def set_stage(stage: str) -> None:
                if cancel_ev.is_set():
                    raise RuntimeError("Job cancelled")
                with self._jobs_lock:
                    self._jobs[job_id]["stage"] = stage

            try:
                from sim_core.world_context import WorldContextBundle

                world_ctx = WorldContextBundle.from_payload(payload, env, environment_id=preset.id)
                atm = AtmosphereModel.from_world_context(
                    env,
                    world_ctx,
                    external_path=preset.weather_field_path,
                    override=spec.atmosphere,
                    cams_dust_path=preset.cams_dust_path,
                )
                if mode == "compare":
                    set_stage("2/4 Scanning terrain-masked radar & running Earliest baseline…")
                    run_earliest = run_simulation(spec.with_policy("earliest"), env=env, atm=atm, world_context=world_ctx)
                    set_stage("3/4 Optimizing Wind-Aware Safe-Window intercept & shrapnel…")
                    run_safe = run_simulation(spec.with_policy("safe_window"), env=env, atm=atm, world_context=world_ctx)
                    runs = [run_earliest, run_safe]
                    # Build comparison summary cleanly using compare_policies shape
                    summary_rows = {}
                    for r in runs:
                        ev = r["evaluation"]
                        exp = ev["shrapnelExposure"] or {}
                        fp = ev["shrapnelFootprint"] or {}
                        ri = ev.get("roadImpact") or {}
                        ad = ev.get("airspaceDeconfliction") or {}
                        summary_rows[ev["policy"]] = {
                            "intercepted": ev["interception"]["intercepted"],
                            "launchTimeS": ev["interception"].get("launchTimeS"),
                            "interceptTimeS": ev["interception"].get("interceptTimeS"),
                            "interceptAglM": ev["interception"].get("interceptAglM"),
                            "protectedMarginM": ev["interception"].get("protectedMarginM"),
                            "buildingHits": exp.get("buildingHits"),
                            "roadHits": exp.get("roadHits"),
                            "protectedZoneHits": exp.get("protectedZoneHits"),
                            "openHits": exp.get("openHits"),
                            "urbanExposureFraction": exp.get("urbanExposureFraction"),
                            "estimatedPopulationExposed": exp.get("estimatedPopulationExposed"),
                            "hazardousHits": exp.get("hazardousHits"),
                            "hazardousBuildingHits": exp.get("hazardousBuildingHits"),
                            "maxImpactEnergyJ": exp.get("maxImpactEnergyJ"),
                            "driftDistanceM": fp.get("driftDistanceM"),
                            "blockedRoadKm": ri.get("blockedRoadKm"),
                            "emergencyDetourDelayS": ri.get("emergencyDetourDelayS"),
                            "compoundDetourDelayS": ri.get("compoundDetourDelayS"),
                            "airspaceWarning": ad.get("warningLevel"),
                        }
                    delta = {}
                    e_row, s_row = summary_rows["earliest"], summary_rows["safe_window"]
                    if e_row["urbanExposureFraction"] is not None and s_row["urbanExposureFraction"] is not None:
                        e_exp, s_exp = e_row["urbanExposureFraction"], s_row["urbanExposureFraction"]
                        red = (e_exp - s_exp) / e_exp if e_exp > 0 else 0.0
                        delta = {
                            "buildingHitsDelta": (s_row["buildingHits"] or 0) - (e_row["buildingHits"] or 0),
                            "roadHitsDelta": (s_row["roadHits"] or 0) - (e_row["roadHits"] or 0),
                            "urbanExposureDelta": round(s_exp - e_exp, 4),
                            "urbanExposureReductionPct": round(red * 100.0, 1),
                        }
                    comparison = {
                        "scenarioId": spec.scenario_id,
                        "seed": spec.seed,
                        "environmentManifestSha256": env.manifest_sha256,
                        "policies": summary_rows,
                        "safeWindowVsEarliest": delta,
                    }
                else:
                    set_stage(f"2/4 Running {mode} simulation with terrain-masked radar & shrapnel…")
                    run_single = run_simulation(spec.with_policy(mode), env=env, atm=atm, world_context=world_ctx)
                    runs = [run_single]
                    comparison = None

                set_stage("4/4 Saving partitioned artifacts & 3D replay bundle…")
                clean_draft = {k: v for k, v in payload.items() if k not in ("_sync", "jobId", "worldContextBundle")}
                clean_draft["environmentId"] = preset.id
                save_run_bundle(runs, run_dir, comparison_summary=comparison, source_draft=clean_draft)
                overlay = _build_result_geojson(env, runs)
                done_iso = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")

                primary_ev = runs[-1]["evaluation"]
                wc_replay = runs[0]["manifest"].get("worldContext") or world_ctx.to_replay_dict(
                    atmosphere_origin=atm.metadata().get("derivedOrigin")
                )
                final_fields = {
                    "status": "completed",
                    "stage": "Completed",
                    "completedAt": done_iso,
                    "comparison": comparison,
                    "worldContextMode": world_ctx.mode,
                    "worldContextSha256": world_ctx.context_sha256,
                    "worldContextSummary": wc_replay.get("provenance"),
                    "summary": {
                        "policy": primary_ev["policy"],
                        "intercepted": primary_ev["interception"]["intercepted"],
                        "interceptTimeS": primary_ev["interception"].get("interceptTimeS"),
                        "exposure": primary_ev.get("shrapnelExposure"),
                        "footprint": primary_ev.get("shrapnelFootprint"),
                        "sensing": primary_ev.get("sensing"),
                        "roadImpact": primary_ev.get("roadImpact"),
                        "airspaceDeconfliction": primary_ev.get("airspaceDeconfliction"),
                    },
                    "resultOverlay": overlay,
                }
                with self._jobs_lock:
                    self._jobs[job_id].update(final_fields)
                    snapshot = dict(self._jobs[job_id])
                (run_dir / "job.json").write_text(json.dumps(snapshot, indent=2), encoding="utf-8")
            except Exception as exc:
                with self._jobs_lock:
                    if cancel_ev.is_set():
                        self._jobs[job_id].update(status="cancelled", stage="Cancelled by operator", error=None)
                    else:
                        self._jobs[job_id].update(status="failed", stage="Failed", error=str(exc))
                    snapshot = dict(self._jobs[job_id])
                (run_dir / "job.json").write_text(json.dumps(snapshot, indent=2), encoding="utf-8")
            finally:
                with self._jobs_lock:
                    self._cancel_flags.pop(job_id, None)

        if sync:
            execute()
        elif self._compute_executor is not None:
            self._compute_executor.submit(execute)
        else:
            threading.Thread(target=execute, name=f"sim-job-{job_id}", daemon=True).start()

        return self.get_run(job_id) or record
