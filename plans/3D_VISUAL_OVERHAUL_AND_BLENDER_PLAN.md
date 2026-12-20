# EMAD 3D Visual Overhaul & Offline Blender Studio Plan

**Status:** Proposed · **Date:** 2026-12-19 · **Scope Alignment:** Visual-only presentation and offline asset/rendering upgrades (`fidelity: "visual_only"`, `computationalUse: false`). Zero changes to deterministic physics (`sim/physics.py`), LOS/obstruction math (`sim_core/obstruction.py`), WTA/viewshed scoring, or EMAD's four-partition boundary.

---

## 1. Root-Cause Diagnosis (Why the Current 3D View Looks Dated)

Inspection of the live `sim/viewer/` screenshots alongside `sim_core/viewer_shared/scene-core.js`, `sim_core/viewer_shared/building-renderer.js`, and `sim/viewer/app.js` pinpoints five concrete rendering causes — **most of which live in Three.js look-development and overlay geometry rather than the GLB actor models**:

1. **Unlit satellite terrain drape (`sim_core/viewer_shared/scene-core.js:305`):**
   `drapeImageryOnTerrain()` wraps the Sentinel-2 texture in `THREE.MeshBasicMaterial`. Because `MeshBasicMaterial` ignores scene lighting and cannot receive shadows, the 10 m satellite photo glows at 100% flat daylight brightness under a pitch-black dusk sky with zero building shadows.
2. **Uncoupled dusk/night lighting (`sim_core/viewer_shared/scene-core.js:154-175`):**
   `HemisphereLight(0xd9ecff, 0x3b352a, 1.45)` + overhead noon `DirectionalLight(0xfff4df, 1.75)` at `[2500, 6200, 1800]` remain fixed when `setSkyPreset('dusk')` or `'night'` is selected. The blinding overhead light washes out the procedural floor slabs, ground AO, and warm emissive windows already implemented in `building-renderer.js` (lines 139–183).
3. **Abrupt floating tile edge (`scene-core.js:131`):**
   `fogDensity = 0.000042` is too weak to blend the tile perimeter into the sky, and there is no infinite outer ground skirt, leaving the Riyadh tile floating in a black void.
4. **Heavy primitive overlays (`sim/viewer/app.js`):**
   - Shrapnel impacts (`app.js:1192`): low-poly opaque `SphereGeometry(radius, 10, 8)` piled like pastel domes.
   - Radar observations (`app.js:1061`): giant 13 m translucent cyan `SphereGeometry(13, 8, 8)` bubbles.
   - Safe-window candidates (`app.js:1097`): floating matte red `SphereGeometry(15..26, 12, 10)` balls.
   - Intercept burst (`app.js:1041`): solid 60 m `SphereGeometry(60, 20, 16)`.
   - Civil airspace & protected zones (`app.js:778, 810, 878`): tall dark `CylinderGeometry` walls blocking the sky.
   - Trajectories & shrapnel trails (`app.js:993, 1010, 1027, 1073, 1170`): 1 px un-antialiased `THREE.LineBasicMaterial`.
5. **No offline 3D authoring studio in front of `emad-gltf-normalizer-v1`:**
   `apps/emad-asset-pipeline/src/normalize.ts` is a post-export sanitizer (`@gltf-transform`, `meshoptimizer`, `sharp`). It cannot sculpt clean hard-surface silhouettes, author crisp Arabic signage UVs, build articulated sub-parts (rotating radar dishes, elevating SAM racks), or render photorealistic offline briefings / `BlenderProc` synthetic datasets.

---

## 2. Target Architecture (Keeping Zero-CDN & Partition Discipline)

```text
[Offline Authoring & Rendering — tools/blender-worker/ (Blender 5.2 LTS / 5.3.1)]
  ├── Master .blend library + raw scripts/trellis_worker/ GLB cleanup
  ├── Exact metric scale, +Z forward, ground pivot, Arabic UVs, clean/dusty variants
  ├── Articulated child nodes (chassis / turret / dish / launcher_rack)
  ├── Offline Cycles 4K briefing renderer (replay.json + staged-surface.glb)
  └── BlenderProc synthetic road-inspection generator (RGB + depth + instance masks)
            │
            ▼ (GLB export only — zero runtime Blender/GPL coupling)
[Deterministic Gate — apps/emad-asset-pipeline + apps/emad-asset-validator]
  ├── emad-gltf-normalizer-v1 (profiles.ts budgets, ±5% dimensional check)
  ├── validate.mjs (hard bytes/tris/texture/extension checks)
  └── models/sim_assets/manifest.json (SHA-256 locked, visual_only)
            │
            ▼ (Loopback HTTP /api/assets/<role>.glb, zero external CDN)
[Interactive Browser Viewers — sim_core/viewer_shared/ + sim/ + salvo_defense/ + sensor_coverage/]
  ├── Lit, tactically graded terrain drape + shadow receiving + horizon skirt/fog
  ├── Coupled dusk/day/night lighting + PMREM IBL reflections
  ├── Sleek tactical overlays (ground rings, Fresnel shells, Line2 ribbons, reticles)
  └── Optional selective UnrealBloomPass (HUD-toggleable, 60 FPS target)
```

---

## 3. Phased Implementation Plan

### Phase 1 — Shared Three.js Atmosphere, Lit Terrain & Building Contrast (Highest Visual ROI)

**Goal:** Upgrade all three 3D viewers (`sim/`, `salvo_defense/`, `sensor_coverage/`) at once by fixing lighting, terrain shading, shadows, and horizon blending in `sim_core/viewer_shared/`.

**Files to modify:**
- `sim_core/viewer_shared/scene-core.js`
- `sim_core/viewer_shared/building-renderer.js`
- `sim/viewer/app.js`, `salvo_defense/viewer/app.js`, `sensor_coverage/viewer/app.js` (wire updated sky/lighting preset hooks)

**Tasks:**
- [ ] **1.1 Convert satellite terrain drape to lit, tactically graded `MeshStandardMaterial` (`scene-core.js:305`):**
  - Replace `MeshBasicMaterial` in `drapeImageryOnTerrain()` with `MeshStandardMaterial({ map: texture, roughness: 0.94, metalness: 0.04 })` and set `mesh.receiveShadow = true`.
  - Inject a lightweight `onBeforeCompile` color-grading uniform (`uTerrainGrade`: desaturation, dark-ops contrast curve, dusk tint, and subtle elevation/grid micro-detail) so 10 m Sentinel-2 imagery reads as a crisp dark-slate/sand tactical surface in `dusk`/`night` while remaining natural in `day`.
- [ ] **1.2 Couple lighting rig & sun elevation to `setSkyPreset()` (`scene-core.js:60-175`):**
  - Store `hemiLight` and `sun` references inside `createSimRendererScene()` and update intensity, color, sun grazing angle, and `renderer.toneMappingExposure` per preset:
    - `dusk`: `hemi = 0.42` (`0x6b93c4` / `0x1c1814`), `sun = 1.25` (`0xffb87a`) at ~18° elevation for long readable building shadows, `exposure = 1.0`.
    - `night`: `hemi = 0.25` (`0x2d4a6b` / `0x0d1117`), `sun = 0.45` (`0x7aa6d6`) moon rim light, `exposure = 0.95`.
    - `day`: `hemi = 0.95`, `sun = 1.55` (`0xfff3db`) at ~38° elevation, `exposure = 1.02`.
  - Switch shadow map to `THREE.PCFSoftShadowMap` and tighten `fitSunShadow()` frustum around the active scenario AOI (or camera target radius) so 10–30 m buildings cast crisp shadows instead of multi-meter blobs.
- [ ] **1.3 Eliminate the floating tile edge (`scene-core.js`):**
  - Add an infinite/large outer horizon ground skirt mesh (`y = terrainMinY - 1.5`) shaded to match the dusk horizon base color with radial distance fade.
  - Add radial edge-alpha or color-blend near the terrain tile boundary and tune `FogExp2` density (`~0.00011` in dusk, scaled to `sceneSize`) so the tile melts seamlessly into the sky dome.
- [ ] **1.4 Add procedural PMREM IBL for PBR GLB reflections (`scene-core.js`):**
  - Generate an offline procedural environment map once at startup via `THREE.PMREMGenerator` (from a lightweight gradient/studio scene — zero external HDR files) and assign `scene.environment` with `scene.environmentIntensity = 0.45` (dusk) / `0.8` (day) so GLB metals and radar dishes catch realistic specular highlights.
- [ ] **1.5 Tune dusk building contrast (`building-renderer.js`):**
  - Ensure building meshes set `castShadow = true` and `receiveShadow = true`.
  - Deepen `groundAo` (`mix(0.45, 1.0, smoothstep(0.0, 10.0, hAbove))`), boost warm window emissive slightly in `dusk`/`night` (`0.75–0.95` so windows trigger selective bloom), and add subtle thin rooftop edge lines (`0x7dd3fc` at low opacity `0.18`) for crisp urban silhouette readability.

**Exit Criteria (Phase 1):**
- Buildings cast clear directional shadows onto the Sentinel-2 terrain drape.
- Warm building windows and rooftop silhouettes read clearly against a darkened, graded dusk terrain.
- No hard black-void drop-off at the tile perimeter from `1 Overview` through `6 Top-Down`.

---

### Phase 2 — Modern Tactical Overlays, Trajectories & Selective Bloom

**Goal:** Replace every "90s plastic sphere / dark cylinder monolith / 1 px line" overlay with crisp, high-contrast tactical graphics inspired by modern defense COPs.

**Files to modify:**
- `sim_core/viewer_shared/tactical-fx.js` (new shared helper module for rings, Fresnel volumes, reticles, and ribbons)
- `sim/viewer/app.js`
- `salvo_defense/viewer/app.js` and `sensor_coverage/viewer/app.js` (adopt shared helpers for visual consistency)

**Tasks:**
- [ ] **2.1 Replace opaque shrapnel impact spheres (`app.js:1192`) with ground-projected tactical rings + severity ticks:**
  - Use an `InstancedMesh` of flat ground-hugging ring quads (`polygonOffset`, custom radial-ring shader with crisp outer stroke + soft inner pulse) color-coded by impact class (building hit = crimson `#ff4d6d`, road hit = amber `#fbbf24`, open ground = muted emerald `#34d399`).
  - Add a thin vertical pin tick (`height` scaled by kinetic energy) so overlapping impacts never turn into an unreadable pile of pastel blobs.
- [ ] **2.2 Replace 1 px `LineBasicMaterial` paths (`app.js:993, 1010, 1027, 1170`) with thick glowing ribbons:**
  - Use `Line2` / `LineGeometry` / `LineMaterial` (from `three/addons/lines/`) or custom tapered ribbon meshes for threat path, interceptor track, radar track, and hazardous shrapnel arcs.
  - Apply alpha/width fade along shrapnel arcs (bright at intercept apex, tapering cleanly to ground impact) and an animated glowing head-pulse at current simulation time `t`.
- [ ] **2.3 Replace giant cyan `Radar Obs` bubbles (`app.js:1061`) with crisp reticle markers:**
  - Replace `SphereGeometry(13, 8, 8)` with small billboarded/wireframe diamond reticles + faint vertical drop-lines to ground elevation.
- [ ] **2.4 Replace red `Candidate Window` balls (`app.js:1097`) with holographic path gates:**
  - Replace `SphereGeometry(15..26, 12, 10)` with thin translucent ring/chevron gates oriented perpendicular to the threat trajectory; keep non-selected candidates subtle (`opacity: 0.35`, smaller scale) and highlight only the selected safe window in bright emerald.
- [ ] **2.5 Replace solid-looking airspace & protected-zone cylinders (`app.js:778, 810, 878`) with Fresnel scanline shells:**
  - Write a reusable `createTacticalVolumeMaterial(color, opts)` shader in `tactical-fx.js`: transparent interior (`alpha ~ 0.04`), glowing Fresnel rim edges (`pow(1.0 - abs(dot(N, V)), 2.5)`), subtle horizontal altitude rings, and crisp top/bottom perimeter rings — eliminating the dark opaque monolith effect in the sky.
- [ ] **2.6 Upgrade intercept burst (`app.js:1041`):**
  - Replace the single 60 m `SphereGeometry` with an expanding thin shockwave torus + compact bright core flash that decays smoothly over `1.5 s` after `interceptTimeS`.
- [ ] **2.7 Add optional selective `UnrealBloomPass` (`scene-core.js` + viewer HUD toggle):**
  - Wire `EffectComposer`, `RenderPass`, `UnrealBloomPass` (`threshold: 0.88`, `strength: 0.35`, `radius: 0.4`), and `OutputPass` behind a HUD toggle (`Bloom` on by default, auto-disabled or toggleable for low-power GPUs) so only emissive trails, impact rings, intercept flashes, and lit building windows glow while terrain and HUD stay razor-sharp.

**Exit Criteria (Phase 2):**
- Zero opaque pastel spheres or sky-blocking dark cylinders remain in `sim/viewer/`.
- Frame rate stays ≥ 50–60 FPS on desktop with `1978 buildings` + `220 shrapnel trails` + `Bloom` enabled.
- Clicking impacts and safe-window gates still opens the exact same telemetry inspection popups.

---

### Phase 3 — Isolated Offline Blender Studio Worker (`tools/blender-worker/`)

**Goal:** Stand up **Blender 5.2 LTS** (maintained through July 2028; or **5.3.1** if native Gaussian Splats are required) as EMAD's primary offline 3D authoring, asset-prep, and rendering backend — cleanly isolated from `.venv-recovery` and EMAD's runtime services.

**Files to create:**
- `tools/blender-worker/README.md`
- `tools/blender-worker/Dockerfile` (Linux + Blender 5.2 LTS + optional `BlenderProc`, for reproducible headless Cycles/EEVEE-EGL runs)
- `tools/blender-worker/prep_asset.py` (headless `bpy` asset normalization & export script)
- `tools/blender-worker/specs/sim_assets_spec.json` (authoritative target dimensions, pivot, forward axis, material variants, and Arabic decal metadata for each role)
- `models/sim_assets_src/` (versioned `.blend` master files + decal textures, kept separate from runtime `models/sim_assets/`)
- `Taskfile.yml` targets (`assets:blender:prep`, `assets:blender:build-all`, `assets:blender:validate`)

**Engineering Guardrails:**
- **Strict environment isolation:** Do **not** install `bpy` into `.venv-recovery` (avoids CPython 3.13 / `rasterio`/`fiona`/`shapely` conflicts). Invoke either local `blender --background --factory-startup --python ...` or an isolated Docker/venv worker.
- **Clean GPL-3.0 boundary:** Keep all `import bpy` scripts strictly inside internal offline `tools/blender-worker/`. Never bundle or import `bpy` in `apps/c4isr-server`, `sim_core/`, or `sim/`. All exported `.glb`, `.png`, `.mp4`, and dataset outputs remain 100% EMAD-owned.
- **Local ENU origin invariant:** All scenes imported into or authored in Blender must use EMAD's local ENU origin (matching `staged-surface.glb`), never raw UTM/ECEF meters, to prevent `float32` vertex jitter.
- **Zero-leakage GLB export rule:** Every `bpy` export script must clear selections, export only explicit named collections, apply all transforms, and pipe directly into `apps/emad-asset-pipeline` (`emad-gltf-normalizer-v1`) → `apps/emad-asset-validator/validate.mjs`.

**Tasks:**
- [ ] **3.1 Create `tools/blender-worker/` scaffold & `Taskfile.yml` entrypoints.**
- [ ] **3.2 Implement `prep_asset.py`:**
  - Opens a master `.blend` or imports a raw `scripts/trellis_worker/` GLB.
  - Enforces exact metric bounding box from `sim_assets_spec.json`, aligns `+Z` forward and `ground`/`center` pivot, applies transforms, cleans loose vertices/non-manifold edges, bakes PBR textures (≤ 1024 px for `sim-tactical-lod1`, ≤ 2048 px for `sim-prop-lod0` / `inspection-hero`), applies clean Arabic signage decals where specified, and exports clean `.glb`.
- [ ] **3.3 Chain `prep_asset.py` → `apps/emad-asset-pipeline` → `apps/emad-asset-validator/validate.mjs` → `models/sim_assets/manifest.json` regeneration.**

---

### Phase 4 — Hero Tactical Asset Upgrade & Articulated Sub-Nodes

**Goal:** Upgrade close-up visual quality (`2 Intercept`, `3 Radar`, `4 Threat` camera presets) by replacing rough raw meshes with clean, hard-surface Blender master `.blend` assets and enabling live sub-part animation in Three.js.

**Files to modify:**
- `models/sim_assets_src/*.blend` (priority master assets)
- `apps/emad-asset-validator/validate.mjs` (optional allowlist for named articulated child nodes in static GLBs while still rejecting skins/external URIs)
- `sim_core/viewer_shared/sim-asset-loader.js` (expose named child nodes `dish`, `turret`, `launcher_rack`, `rotor` on instantiated actor groups)
- `sim/viewer/app.js` and `salvo_defense/viewer/app.js` (drive smooth dish rotation & launcher elevation from live replay telemetry)

**Priority Asset Wave (highest close-up visibility first):**
1. **`radar.glb`** — Clean phased-array mast/trailer + separable `dish` / `turret` node for continuous azimuth sweep.
2. **`tier1_sam.glb` & `tier2_shorad.glb`** — Sharp TEL chassis + separable `launcher_rack` node that elevates toward the assigned intercept azimuth/elevation.
3. **`one_way_uav.glb`, `cruise_missile.glb`, `ballistic_missile.glb`, `interceptor.glb`** — Crisp aerodynamic fins, nose cones, and dedicated `emad_team_accent` emissive strips.
4. **`municipal_barrier_clean.glb` / `municipal_barrier_dusty.glb`** — Shared master `.blend` with crisp UV-mapped Arabic signage and procedural dust/wear variant.
5. **Optional Riyadh Landmark Props (`inspection-hero` profile)** — 2–3 recognizable local silhouette landmarks anchored onto `staged-surface.glb` for immediate geographic orientation.

---

### Phase 5 — Offline Blender Cycles Briefing Renderer & `BlenderProc` Synthetic Data

**Goal:** Unlock the two capabilities that browser Three.js cannot match: photorealistic offline executive briefings and labeled synthetic vision datasets.

**Files to create:**
- `tools/blender-worker/render_replay.py` (uses `bpy` + `databpy` for fast NumPy trajectory/shrapnel point-cloud ingestion)
- `tools/blender-worker/blenderproc_road.py` (paired clear vs. obstructed Saudi road generator)

**Tasks:**
- [ ] **5.1 Offline Cycles Briefing Renderer (`render_replay.py`):**
  - Reads `replay.json`, `staged-surface.glb`, Sentinel-2 drape, and `models/sim_assets/*.glb` in local ENU coordinates.
  - Sets up physical Nishita sky (matching scenario time/sun angle), subtle volumetric dust haze (scaled from CAMS/ERA5 visibility), glowing missile/shrapnel trails, and Cycles + OpenImageDenoise (works headless on Windows, macOS, and Linux).
  - Outputs 4K keyframe stills (`intercept.png`, `overview.png`, `impacts.png`) or an MP4 sequence via `ffmpeg`.
- [ ] **5.2 `BlenderProc` Road-Obstruction Dataset Pipeline (`blenderproc_road.py`):**
  - Runs inside the Linux Docker worker (`tools/blender-worker/Dockerfile`) for reproducible headless rendering.
  - Renders paired Riyadh road poses (clear vs. obstructed with `municipal_barrier_*`, `traffic_cone`, `debris_marker`) with pinned random seed, camera intrinsics/extrinsics, and lighting.
  - Outputs aligned **RGB + depth + instance segmentation masks** + provenance manifest (explicitly tagged synthetic).

---

## 4. Verification & Acceptance Checklist

| Gate | How to Verify | Pass Condition |
| :--- | :--- | :--- |
| **Physics & Partition Isolation** | Run `.\.venv-recovery\Scripts\python.exe -m unittest discover -s sim/tests -v` | 100% pass; zero changes to `truth.json`, `observations.json`, or `evaluation.json`. |
| **Asset Contract & SHA-256** | Run `node --test apps/emad-asset-validator/validator.test.mjs` and validate all `models/sim_assets/*.glb` | Zero validator errors; all 16+ assets within `profiles.ts` triangle/byte/texture/±5% dimension budgets. |
| **Zero-CDN Offline Check** | Open `sim/viewer/`, `salvo_defense/viewer/`, `sensor_coverage/viewer/` with browser DevTools Network offline/loopback filter | 0 external network requests; all shaders, PMREM IBL, bloom, and GLBs load locally. |
| **Visual QA (Before vs. After)** | Capture Playwright / browser screenshots across all 6 camera presets (`1 Overview`–`6 Top-Down`) and all 3 presets (`Dusk`, `Day`, `Night`) | Ground receives building shadows; horizon edge invisible; no opaque pastel impact spheres or dark sky monoliths; ≥ 50–60 FPS. |
| **Offline Blender Pipeline** | Run `task assets:blender:prep` on one test asset and `render_replay.py` on a sample `replay.json` | Clean GLB passes `emad-gltf-normalizer-v1` + `validate.mjs`; Cycles still renders cleanly headless. |

---

## 5. Recommended Execution Order

1. **Start with Phase 1 + Phase 2** (pure Three.js in `sim_core/viewer_shared/` and `sim/viewer/app.js`). This delivers **~80–90% of the visual transformation** immediately across the live browser simulator you showed in the screenshots — with zero new runtime dependencies.
2. **Follow with Phase 3 + Phase 4** (`tools/blender-worker/` + master `.blend` hero models & articulated radar/SAM nodes) to make close-up camera presets look sharp and authentic.
3. **Add Phase 5** (`render_replay.py` + `blenderproc_road.py`) once the master `.blend` library is in place, giving you 4K Cycles briefings and labeled synthetic road-inspection datasets from the exact same verified assets.
