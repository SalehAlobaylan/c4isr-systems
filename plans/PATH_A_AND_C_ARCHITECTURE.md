# EMAD 3D Simulation — Path A (Production Three.js Geospatial) & Path C (UE5 + Cesium) Architecture

> **Strict EMAD Boundary:** All 3D visual upgrades remain `fidelity: "visual_only"` (`computationalUse: false`), zero-CDN offline compatible, and strictly decoupled from deterministic physics, LOS/obstruction, and WTA/viewshed scoring.

## 1. Curated Reference Sources

### Path A — Production Geospatial Three.js Stack (Implemented & Extensible)
| Component | Source | Role in EMAD |
| :--- | :--- | :--- |
| **Physical Atmosphere & Clouds** | [`takram-design-engineering/three-geospatial`](https://github.com/takram-design-engineering/three-geospatial) · [`@takram/three-atmosphere`](https://www.npmjs.com/package/%40takram%2Fthree-atmosphere) · [`@takram/three-clouds`](https://github.com/takram-design-engineering/three-geospatial/blob/main/packages/clouds/README.md) | Eric Bruneton Precomputed Atmospheric Scattering (Rayleigh + single Mie LUT), `AerialPerspectiveEffect`, `SunLight`, `SkyLightProbe`, volumetric clouds with Beer Shadow Maps (MIT). |
| **OGC 3D Tiles 1.1 in Three.js** | [`NASA-AMMOS/3DTilesRendererJS`](https://github.com/NASA-AMMOS/3DTilesRendererJS) · [OGC 3D Tiles Resources (`py3dtilers`, `cdb-to-3dtiles`)](https://github.com/CesiumGS/3d-tiles/blob/main/RESOURCES.md) | Hierarchical LOD (H-LOD) & Draco glTF streaming for local/offline photogrammetry, CityGML, or LiDAR tilesets via `sim_core/viewer_shared/tiles3d-bridge.js`. |
| **Ground Truth Ambient Occlusion** | [Three.js `GTAOPass`](https://threejs.org/examples/webgl_postprocessing_gtao.html) · [`pmndrs/postprocessing` + `N8AO`](https://discourse.threejs.org/t/new-ambient-occlusion-example-hbao-vs-n8ao/58847) | Screen-space horizon-based ambient occlusion grounding urban buildings and vehicles onto terrain (already vendored locally in `three@0.180.0`). |
| **Volumetric Normal-Blended Smoke** | [Three.js Smoke Plumes & Ground Mist](https://www.shanebrumback.com/articles/threejs-smoke-effect.html) · [Three.js `Material.depthWrite`](https://threejs.org/docs/#api/en/materials/Material.depthWrite) | Soft procedural radial-gradient smoke/dust plumes using `THREE.NormalBlending` + `depthWrite: false` (never `AdditiveBlending`) drifted by ERA5 wind vectors. |
| **Defense COP Visual Language** | [Anduril Lattice CENTCOM Desert Showcase](https://www.anduril.com/news/anduril-s-lattice-showcased-in-u-s-central-command-s-desert-guardian-1-0) · [Anduril Lattice Land Systems](https://www.anduril.com/news/land-systems-software) | High-res terrain as visual hero, razor-thin muted vector perimeters, subtle translucent sensor wedges, minimal symbology, and realistic smoke plumes. |

### Path C — Parallel Cinema/AAA Real-Time Renderer (Future Additive Option — Zero Impact on Path A)
| Component | Source | Role alongside Path A |
| :--- | :--- | :--- |
| **Cesium for Unreal (UE5)** | [Cesium Releases (Cesium for Unreal & 3D Tiles)](https://cesium.com/blog/2026/05/01/cesium-releases-in-may-2026) · [3D Gaussian Splat Tilesets with HLOD](https://cesium.com/learn/cesiumjs-learn/3d-guassian-splat-tilesets-lods/) | Streams the exact same local/offline OGC 3D Tiles + terrain into Unreal Engine 5 (Lumen + Nanite + Niagara volumetric smoke/trails) for desktop or LAN Pixel Streaming without removing Path A. |

---

## 2. What Was Implemented in Path A

1. **Physical Rayleigh/Mie Atmosphere & Aerial Perspective (`sim_core/viewer_shared/scene-core.js`):**
   - Upgraded sky dome to physically inspired Rayleigh zenith optical depth + Henyey-Greenstein Mie sun halo/disc + desert horizon turbidity + smooth lower-hemisphere ground dust blend (no hard black void).
   - Upgraded `drapeImageryOnTerrain()` with DEM normal-based topographic hillshade micro-contrast, subtle desert/urban micro-grain, and distance-coupled aerial perspective haze.
   - Upgraded `createTacticalComposer()` to wire local vendored **`GTAOPass`** (Ground Truth Ambient Occlusion, toggled via **Contact AO (GTAO)**) + restrained `UnrealBloomPass` (off by default in daylight) + `OutputPass`.
2. **Riyadh PBR Architectural Buildings (`sim_core/viewer_shared/building-renderer.js`):**
   - Replaced flat blue-gray dot-matrix boxes with per-building Riyadh sandstone/limestone/travertine & glass-tower palettes, recessed glazing, rooftop mechanical/HVAC detail, deep base contact AO, and `uNightFactor`-gated window glow (0.0 in Day, 0.65 in Dusk, 1.0 in Night).
3. **Lattice-Style Restrained Tactical Overlays, Conformed Roads & Volumetric Smoke (`sim_core/viewer_shared/tactical-fx.js`, `sim/viewer/app.js`):**
   - Replaced 1 px yellow OSM road lines with 3D conformed charcoal asphalt road ribbons (`createConformedRoadMesh`) with dashed centerlines and `polygonOffset`.
   - Replaced glowing neon cylinders/blobs with normal-blended thin perimeter rings + 8 compass altitude ticks, dark-haloed crosshair impact markers, crisp thin trajectory ribbons + vertical altitude drop-lines, and subtle shrapnel traces.
   - Added `createSmokePlumeSystem()` (`THREE.NormalBlending`, `depthWrite: false`) driven by EMAD's actual ERA5 `windProfile` for the intercept airburst cloud, top hazardous ground impacts, and FIRMS `thermal_smoke_plume` hazards.
4. **Drop-In Offline OGC 3D Tiles 1.1 Bridge (`sim_core/viewer_shared/tiles3d-bridge.js`):**
   - Computes exact WGS84 ECEF → EMAD local ENU Y-up transform (`buildEcefToEnuThreeMatrix`) and automatically mounts local OGC 3D Tilesets (`/api/runs/<id>/tiles3d/tileset.json`) when a tileset + vendored `3d-tiles-renderer` bundle are provided.

---

## 3. Side-by-Side Path C (UE5 + Cesium for Unreal) Integration Contract

Path C can be added later as an optional sibling viewer (`apps/emad-ue5-viewer/`) with **zero breaking changes** to Path A because both viewers consume the exact same EMAD contracts:

- **Simulation Replay Feed:** `GET /api/runs/<jobId>/replay.json?view=operator|debrief` (same ENU trajectories, radar obs, intercept time/position, shrapnel impacts, ERA5 wind profile, and `viewerContext.origin` WGS84 anchor).
- **Shared Geospatial Tiles:** Any local offline OGC 3D Tileset (`tileset.json` + `.glb`/`.b3dm`) placed under the AOI environment folder is consumed simultaneously by **Path A** (`tiles3d-bridge.js` + `3DTilesRendererJS`) and **Path C** (`ACesium3DTileset` in UE5).
- **Shared Asset Spec:** The curated glTF/GLB assets produced by `tools/blender-worker/` (`specs/sim_assets_spec.json`) import directly into both Three.js (`sim-asset-loader.js`) and Unreal Engine 5.
