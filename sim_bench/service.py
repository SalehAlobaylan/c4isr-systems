"""Stateful HTTP Service for EMAD Monte Carlo Debris, ML Surrogate & AI Benchmarks (Port 8768)."""
from __future__ import annotations

import json
from pathlib import Path
import threading
from typing import Any

import numpy as np

from salvo_defense.wta import DEFAULT_AI_WTA_PATH, load_ai_wta_model
from sim_core.atmosphere import AtmosphereModel, AtmosphereOverrideConfig
from sim_core.cache import SharedBiomeCache
from sim_core.environment import EnvironmentModel
from sim_core.registry import BiomePreset, discover_biomes
from sim_core.road_impact import get_road_analyzer
from sim_core.traffic import check_traffic_deconfliction, tracks_from_world_context
from sim_core.world_context import WorldContextBundle

from . import SIM_BENCH_VERSION
from .benchmark import DEFAULT_BENCH_OUT, run_benchmark_suite
from .debris_mc import run_monte_carlo_debris
from .surrogate import DEFAULT_SURROGATE_PATH, load_debris_surrogate

REPO_ROOT = Path(__file__).resolve().parents[1]


class BenchService:
    """Serves Monte Carlo debris risk heatmaps, ML model metadata, and AI WTA leaderboards."""

    def __init__(
        self,
        *,
        repo_root: Path = REPO_ROOT,
        public_origin: str = "http://127.0.0.1:8768",
        biome_cache: SharedBiomeCache | None = None,
    ) -> None:
        self.repo_root = Path(repo_root).resolve()
        self.public_origin = public_origin.rstrip("/")
        self._biome_cache = biome_cache or SharedBiomeCache(self.repo_root)
        self._presets: dict[str, BiomePreset] = self._biome_cache.presets
        self._bench_lock = threading.Lock()
        self._bench_running = False

    def _get_env(self, env_id: str) -> tuple[BiomePreset, EnvironmentModel]:
        return self._biome_cache.get_env(env_id)

    def health(self) -> dict[str, Any]:
        return {
            "status": "ok",
            "service": "emad-sim-bench",
            "engineVersion": SIM_BENCH_VERSION,
            "surrogateLoaded": load_debris_surrogate() is not None,
            "aiPolicyLoaded": load_ai_wta_model() is not None,
            "environmentCount": len(self._presets),
            "benchmarkRunning": self._bench_running,
        }

    def list_environments(self) -> list[dict[str, Any]]:
        out = []
        for p in self._presets.values():
            _, env = self._get_env(p.id)
            cx = 0.5 * (env.east_min + env.east_max)
            cy = 0.5 * (env.north_min + env.north_max)
            lon, lat, _ = env.enu_to_geodetic(cx, cy, env.up_median)
            out.append(
                {
                    "id": p.id,
                    "title": p.title,
                    "biome": p.biome,
                    "boundsWgs84": [round(v, 6) for v in env.bounds_wgs84],
                    "centerLonLat": [round(lon, 6), round(lat, 6)],
                    "buildingCount": len(env.buildings),
                }
            )
        return out

    def models_status(self) -> dict[str, Any]:
        sur = load_debris_surrogate()
        ai_meta = None
        if DEFAULT_AI_WTA_PATH.is_file():
            raw = np.load(DEFAULT_AI_WTA_PATH, allow_pickle=False)
            if "metadata_json" in raw:
                ai_meta = json.loads(str(raw["metadata_json"]))
        return {
            "debrisSurrogate": {
                "available": sur is not None,
                "path": str(DEFAULT_SURROGATE_PATH.relative_to(self.repo_root)) if DEFAULT_SURROGATE_PATH.is_file() else None,
                "metadata": sur.metadata if sur is not None else None,
            },
            "aiWtaPolicy": {
                "available": DEFAULT_AI_WTA_PATH.is_file(),
                "path": str(DEFAULT_AI_WTA_PATH.relative_to(self.repo_root)) if DEFAULT_AI_WTA_PATH.is_file() else None,
                "metadata": ai_meta,
            },
        }

    def run_monte_carlo(self, payload: dict[str, Any]) -> dict[str, Any]:
        env_id = str(payload.get("environmentId") or next(iter(self._presets)))
        preset, env = self._get_env(env_id)
        lon = payload.get("lon")
        lat = payload.get("lat")
        if lon is not None and lat is not None:
            ie, in_, _ = env.geodetic_to_enu(float(lon), float(lat), env.up_median)
        else:
            ie = 0.5 * (env.east_min + env.east_max)
            in_ = 0.5 * (env.north_min + env.north_max)
        g = env.height_at(ie, in_, fallback=env.up_median)
        agl = max(50.0, min(3500.0, float(payload.get("interceptAglM", 550.0))))
        spd = max(30.0, min(500.0, float(payload.get("threatSpeedMps", 120.0))))
        hdg_deg = float(payload.get("threatHeadingDeg", 45.0))
        hr = np.radians(hdg_deg)
        vel = (float(np.sin(hr) * spd), float(np.cos(hr) * spd), -12.0)

        world_ctx = WorldContextBundle.from_payload(payload, env, environment_id=preset.id)
        wind_add = payload.get("windAddEnuMps") or [0.0, 0.0, 0.0]
        ov = AtmosphereOverrideConfig(
            wind_scale=max(0.0, min(6.0, float(payload.get("windScale", 1.0)))),
            wind_add_enu_mps=[float(wind_add[0]), float(wind_add[1]), 0.0],
        )
        atm = AtmosphereModel.from_world_context(
            env,
            world_ctx,
            external_path=preset.weather_field_path,
            override=ov,
            cams_dust_path=preset.cams_dust_path,
        )
        raw_sigma = payload.get("windSigmaMps")
        wind_sigma = (
            float(raw_sigma)
            if raw_sigma is not None and not bool(payload.get("useWorldGustSigma", False))
            else atm.gust_sigma_mps(float(raw_sigma) if raw_sigma is not None else 3.5)
        )
        if raw_sigma is None and world_ctx.weather is not None and world_ctx.weather.wind_gust_sigma_mps is not None:
            wind_sigma = float(world_ctx.weather.wind_gust_sigma_mps)

        res = run_monte_carlo_debris(
            env=env,
            atm=atm,
            intercept_enu=(ie, in_, g + agl),
            threat_vel_enu=vel,
            n_trials=int(payload.get("trials", 120)),
            frags_per_trial=int(payload.get("fragmentsPerTrial", 36)),
            wind_sigma_mps=wind_sigma,
            pos_sigma_m=float(payload.get("posSigmaM", 45.0)),
            seed=int(payload.get("seed", 20261127)),
        )
        # Attach world-context traffic deconfliction, compound hazard road check, and provenance
        tracks, obs_tr, syn_tr = tracks_from_world_context(env, world_ctx, duration_s=120.0, seed=int(payload.get("seed", 20261127)))
        res["airspaceDeconfliction"] = check_traffic_deconfliction(tracks, (ie, in_, g + agl), 0.0)
        if world_ctx.road_hazards():
            res["compoundRoadHazards"] = get_road_analyzer(env).evaluate_debris_impact(
                np.array([ie], dtype=np.float64),
                np.array([in_], dtype=np.float64),
                np.array([True], dtype=bool),
                protected_center=(ie, in_),
                world_hazards=world_ctx.hazards,
            )
        res["atmosphere"] = atm.metadata()
        res["windSigmaUsedMps"] = round(wind_sigma, 2)
        res["worldContext"] = world_ctx.to_replay_dict(
            effective_traffic_observed=obs_tr,
            effective_traffic_synthetic=syn_tr,
            atmosphere_origin=atm.metadata().get("derivedOrigin"),
        )
        # Also include instant ML surrogate comparison if trained
        sur = load_debris_surrogate()
        if sur is not None:
            we, wn, _, _, _ = atm.sample(np.array([ie]), np.array([in_]), np.array([g + agl]), ground_up_m=np.array([g]))
            res["surrogatePreview"] = sur.predict_exposure(
                intercept_enu=np.array([ie, in_, g + agl]),
                threat_vel_enu=np.array(vel),
                wind_en=(float(we[0]), float(wn[0])),
                agl_m=agl,
                env=env,
            )
        return res

    def get_leaderboard(self) -> dict[str, Any] | None:
        if DEFAULT_BENCH_OUT.is_file():
            return json.loads(DEFAULT_BENCH_OUT.read_text(encoding="utf-8"))
        return None

    def run_leaderboard(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._bench_lock:
            self._bench_running = True
            try:
                biomes = payload.get("biomes")
                seeds_in = payload.get("seeds") or [1001, 2002]
                wc_payload = payload if ("worldContextBundle" in payload or "worldContext" in payload) else None
                return run_benchmark_suite(
                    env_ids=list(biomes) if biomes else None,
                    seeds=tuple(int(s) for s in seeds_in[:4]),
                    out_path=DEFAULT_BENCH_OUT,
                    world_context_payload=wc_payload,
                )
            finally:
                self._bench_running = False
