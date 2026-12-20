# EMAD Offline Blender Studio Worker (`tools/blender-worker`)

Isolated, air-gapped Blender 5.2 LTS / Python worker for EMAD's 3D visual pipeline.

## Architectural & License Boundary
- **Visual-Only Separation:** Outputs from this worker are strictly `fidelity: "visual_only"` (`computationalUse: false`). They never modify deterministic physics (`sim/physics.py`), LOS/obstruction (`sim_core/obstruction.py`), or scoring.
- **Process Isolation (GPL-3.0):** Never install `bpy` into `.venv-recovery`. All `import bpy` scripts live strictly under `tools/blender-worker/` and execute via a standalone Blender binary (`blender --background --python ...`) or the isolated `Dockerfile`.
- **Single Validation Gate:** Every exported `.glb` flows through `apps/emad-asset-pipeline` (`@gltf-transform/*`, `meshoptimizer`, `sharp`) and `apps/emad-asset-validator/validate.mjs` before entering `models/sim_assets/`.

## Scripts
1. **`prep_asset.py`** — Normalizes a `.blend`, `.glb`, `.fbx`, or `.obj` source model to EMAD's canonical ENU/glTF conventions (meters, `+Z` forward, ground or center pivot, target real-world dimensions from `specs/sim_assets_spec.json`, articulated child node preservation for `dish` / `turret` / `launcher_rack` / `rotor`, triangle budget enforcement), exports a clean `.glb`, and optionally invokes `apps/emad-asset-pipeline` normalization.
2. **`render_replay.py`** — Headless Cycles renderer (with OpenImageDenoise) that ingests an EMAD `replay.json` and terrain/asset GLBs to produce 4K still plates or animated debrief frames. Works headless on Windows, macOS, and Linux via Cycles (`CYCLES`); avoid headless EEVEE on Windows CLI without an active desktop session.
3. **`blenderproc_road.py`** — Generates paired clear vs. obstructed Saudi road scenes (RGB, depth, and instance segmentation masks) for EMAD's road-obstruction vision benchmarks.

## Quick Usage
```bash
# 1. Prep a Blender hero/tactical asset and chain into EMAD's normalizer
task assets:blender:prep INPUT=path/to/radar.blend ROLE=radar OUT=tmp/blender_out/radar.glb

# 2. Render a 4K Cycles executive briefing frame from a saved replay.json
task assets:blender:render-replay REPLAY=tmp/replay.json OUT=tmp/briefing_4k.png

# 3. Validate all simulation assets against EMAD's portable profile
task assets:blender:validate
```
