"""Paired clear vs. obstructed Saudi road synthetic dataset generator.

Run inside a Blender / BlenderProc isolated environment:
    blender --background --factory-startup --python tools/blender-worker/blenderproc_road.py -- \
        --assets-dir models/sim_assets --out-dir tmp/road_dataset --pairs 10 --seed 20261125

Generates paired overhead/oblique RGB frames and JSON ground-truth annotations
for clear roadways vs. barrier/cone/debris obstructed roadways.
"""

from __future__ import annotations

import argparse
import json
import math
import random
import sys
from pathlib import Path

try:
    import bpy  # type: ignore
    from mathutils import Vector  # type: ignore
except ImportError as exc:  # pragma: no cover
    raise SystemExit(
        "blenderproc_road.py must be invoked via Blender (`blender --background --python ...`)."
    ) from exc


def parse_args(argv: list[str]) -> argparse.Namespace:
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    parser = argparse.ArgumentParser(description="EMAD paired road-obstruction synthetic dataset generator")
    parser.add_argument("--assets-dir", default="models/sim_assets", help="Directory containing EMAD prop GLBs")
    parser.add_argument("--out-dir", required=True, help="Output directory for paired renders & metadata")
    parser.add_argument("--pairs", type=int, default=4, help="Number of clear/obstructed pairs to render")
    parser.add_argument("--seed", type=int, default=20261125, help="Deterministic RNG seed")
    parser.add_argument("--samples", type=int, default=32, help="Cycles samples per frame")
    return parser.parse_args(argv)


def setup_scene(samples: int) -> bpy.types.Object:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = samples
    scene.cycles.use_denoising = True
    scene.render.resolution_x = 1024
    scene.render.resolution_y = 1024

    # Arid desert ground + asphalt road strip
    bpy.ops.mesh.primitive_plane_add(size=120.0, location=(0.0, 0.0, 0.0))
    desert = bpy.context.active_object
    d_mat = bpy.data.materials.new("SaudiSand")
    d_mat.use_nodes = True
    d_mat.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (0.58, 0.48, 0.36, 1.0)
    d_mat.node_tree.nodes["Principled BSDF"].inputs["Roughness"].default_value = 0.94
    desert.data.materials.append(d_mat)

    bpy.ops.mesh.primitive_plane_add(size=1.0, location=(0.0, 0.0, 0.03))
    road = bpy.context.active_object
    road.scale = (11.0, 120.0, 1.0)
    r_mat = bpy.data.materials.new("Asphalt")
    r_mat.use_nodes = True
    r_mat.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (0.12, 0.13, 0.14, 1.0)
    r_mat.node_tree.nodes["Principled BSDF"].inputs["Roughness"].default_value = 0.85
    road.data.materials.append(r_mat)

    # Sun light
    light_data = bpy.data.lights.new("Sun", type="SUN")
    light_data.energy = 3.2
    light_obj = bpy.data.objects.new("Sun", light_data)
    bpy.context.scene.collection.objects.link(light_obj)
    light_obj.rotation_euler = (math.radians(42.0), math.radians(15.0), math.radians(35.0))

    # Oblique UAV/satellite camera
    cam_data = bpy.data.cameras.new("RoadCam")
    cam_data.lens = 50.0
    cam_obj = bpy.data.objects.new("RoadCam", cam_data)
    bpy.context.scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj
    return cam_obj


def spawn_obstruction_cluster(rng: random.Random, assets_dir: Path) -> list:
    spawned = []
    barrier_glb = assets_dir / "municipal_barrier_clean.glb"
    debris_glb = assets_dir / "debris_marker.glb"
    count = rng.randint(2, 5)
    for idx in range(count):
        x = rng.uniform(-3.8, 3.8)
        y = rng.uniform(-12.0, 12.0)
        yaw = rng.uniform(0.0, math.tau)
        before = set(bpy.data.objects)
        if idx == 0 and barrier_glb.exists():
            bpy.ops.import_scene.gltf(filepath=str(barrier_glb))
        elif debris_glb.exists():
            bpy.ops.import_scene.gltf(filepath=str(debris_glb))
        else:
            bpy.ops.mesh.primitive_cube_add(size=1.4, location=(x, y, 0.7))
        created = [o for o in bpy.data.objects if o not in before]
        for obj in created:
            if obj.parent is None:
                obj.location = Vector((x, y, obj.location.z))
                obj.rotation_euler.z = yaw
        spawned.extend(created)
    return spawned


def main() -> int:
    args = parse_args(sys.argv)
    rng = random.Random(args.seed)
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    assets_dir = Path(args.assets_dir).resolve()

    cam_obj = setup_scene(args.samples)
    manifest = {"schema": "emad.synthetic-road-pairs.v1", "seed": args.seed, "pairs": []}

    for idx in range(args.pairs):
        alt = rng.uniform(28.0, 55.0)
        offset_x = rng.uniform(-14.0, 14.0)
        cam_obj.location = Vector((offset_x, -18.0, alt))
        direction = Vector((0.0, 0.0, 0.0)) - cam_obj.location
        cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()

        clear_path = out_dir / f"pair_{idx:03d}_clear.png"
        bpy.context.scene.render.filepath = str(clear_path)
        bpy.ops.render.render(write_still=True)

        obstructions = spawn_obstruction_cluster(rng, assets_dir)
        obs_path = out_dir / f"pair_{idx:03d}_obstructed.png"
        bpy.context.scene.render.filepath = str(obs_path)
        bpy.ops.render.render(write_still=True)

        for obj in obstructions:
            bpy.data.objects.remove(obj, do_unlink=True)

        manifest["pairs"].append(
            {
                "id": idx,
                "clear": clear_path.name,
                "obstructed": obs_path.name,
                "cameraAltitudeM": round(alt, 2),
            }
        )

    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(json.dumps({"generatedPairs": args.pairs, "outDir": str(out_dir)}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
