"""Headless Cycles 4K executive briefing renderer for EMAD replay.json bundles.

Run inside Blender's isolated Python runtime:
    blender --background --factory-startup --python tools/blender-worker/render_replay.py -- \
        --replay tmp/replay.json --terrain tmp/terrain.glb --output tmp/briefing_4k.png

Renders strictly visual-only executive plates with physical Nishita dusk sky,
OpenImageDenoise, crisp trajectory ribbons, and terrain/building context.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

try:
    import bpy  # type: ignore
    from mathutils import Vector  # type: ignore
except ImportError as exc:  # pragma: no cover
    raise SystemExit(
        "render_replay.py must be invoked via Blender (`blender --background --python ...`)."
    ) from exc


def parse_args(argv: list[str]) -> argparse.Namespace:
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    parser = argparse.ArgumentParser(description="EMAD Cycles 4K replay briefing renderer")
    parser.add_argument("--replay", required=True, help="Path to EMAD replay.json")
    parser.add_argument("--terrain", default="", help="Optional path to verified terrain .glb")
    parser.add_argument("--policy", default="safe_window", help="Policy key inside replay['runs']")
    parser.add_argument("--output", required=True, help="Output PNG path")
    parser.add_argument("--width", type=int, default=3840, help="Render width in pixels")
    parser.add_argument("--height", type=int, default=2160, help="Render height in pixels")
    parser.add_argument("--samples", type=int, default=96, help="Cycles samples per pixel")
    return parser.parse_args(argv)


def enu_to_blender(enu: list[float]) -> Vector:
    # ENU (East, North, Up) maps directly to Blender (X=East, Y=North, Z=Up)
    return Vector((float(enu[0]), float(enu[1]), float(enu[2])))


def setup_cycles_dusk(width: int, height: int, samples: int) -> None:
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = samples
    scene.cycles.use_denoising = True
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.image_settings.file_format = "PNG"
    scene.view_settings.view_transform = "AgX"

    world = bpy.data.worlds.new("EMAD_Dusk_World")
    scene.world = world
    world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputWorld")
    bg = nt.nodes.new("ShaderNodeBackground")
    sky = nt.nodes.new("ShaderNodeTexSky")
    sky.sky_type = "NISHITA"
    sky.sun_elevation = math.radians(11.0)
    sky.sun_rotation = math.radians(235.0)
    sky.air_density = 1.35
    sky.dust_density = 1.6
    bg.inputs["Strength"].default_value = 0.45
    nt.links.new(sky.outputs["Color"], bg.inputs["Color"])
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])


def make_emissive_mat(name: str, rgba: tuple[float, float, float, float], strength: float = 4.0):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    em = nt.nodes.new("ShaderNodeEmission")
    em.inputs["Color"].default_value = rgba
    em.inputs["Strength"].default_value = strength
    nt.links.new(em.outputs["Emission"], out.inputs["Surface"])
    return mat


def add_trajectory_curve(name: str, points: list[Vector], mat, bevel_depth: float = 3.5) -> None:
    if len(points) < 2:
        return
    curve_data = bpy.data.curves.new(name=name, type="CURVE")
    curve_data.dimensions = "3D"
    curve_data.bevel_depth = bevel_depth
    curve_data.bevel_resolution = 4
    spline = curve_data.splines.new("POLY")
    spline.points.add(len(points) - 1)
    for idx, pt in enumerate(points):
        spline.points[idx].co = (pt.x, pt.y, pt.z, 1.0)
    obj = bpy.data.objects.new(name, curve_data)
    obj.data.materials.append(mat)
    bpy.context.scene.collection.objects.link(obj)


def main() -> int:
    args = parse_args(sys.argv)
    replay = json.loads(Path(args.replay).read_text(encoding="utf-8"))
    bpy.ops.wm.read_factory_settings(use_empty=True)
    setup_cycles_dusk(args.width, args.height, args.samples)

    if args.terrain and Path(args.terrain).exists():
        bpy.ops.import_scene.gltf(filepath=str(Path(args.terrain).resolve()))
    else:
        bpy.ops.mesh.primitive_plane_add(size=12000.0, location=(0.0, 0.0, 0.0))

    runs = replay.get("runs", {})
    run_obj = runs.get(args.policy) or next(iter(runs.values()), {})
    truth = run_obj.get("truth") or {}

    threat_pts = [enu_to_blender(s["enu"]) for s in truth.get("threatTrajectory", []) if "enu" in s]
    int_pts = [enu_to_blender(s["enu"]) for s in truth.get("interceptorTrajectory", []) if "enu" in s]

    add_trajectory_curve("ThreatPath", threat_pts, make_emissive_mat("ThreatRed", (1.0, 0.25, 0.38, 1.0), 5.0), 4.0)
    add_trajectory_curve("InterceptorPath", int_pts, make_emissive_mat("IntGreen", (0.28, 0.95, 0.65, 1.0), 5.0), 3.2)

    # Impact markers
    imp_mat = make_emissive_mat("ImpactAmber", (1.0, 0.62, 0.18, 1.0), 6.0)
    impacts = truth.get("shrapnel", {}).get("impacts", [])
    for idx, imp in enumerate(impacts[:250]):
        if "enu" not in imp:
            continue
        p = enu_to_blender(imp["enu"])
        bpy.ops.mesh.primitive_cylinder_add(
            vertices=24,
            radius=14.0 if imp.get("hazardous") else 8.0,
            depth=2.0,
            location=(p.x, p.y, p.z + 1.5),
        )
        bpy.context.active_object.name = f"Impact_{idx}"
        bpy.context.active_object.data.materials.append(imp_mat)

    # Focus camera on intercept or centroid
    focus = Vector((0.0, 0.0, 80.0))
    if truth.get("intercept", {}).get("interceptEnu"):
        focus = enu_to_blender(truth["intercept"]["interceptEnu"])
    elif threat_pts:
        focus = threat_pts[len(threat_pts) // 2]

    cam_data = bpy.data.cameras.new("BriefingCamera")
    cam_data.lens = 35.0
    cam_data.clip_end = 50000.0
    cam_obj = bpy.data.objects.new("BriefingCamera", cam_data)
    bpy.context.scene.collection.objects.link(cam_obj)
    cam_obj.location = focus + Vector((-1600.0, -1900.0, 950.0))
    direction = focus - cam_obj.location
    cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    bpy.context.scene.camera = cam_obj

    out_path = Path(args.output).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    bpy.context.scene.render.filepath = str(out_path)
    bpy.ops.render.render(write_still=True)
    print(json.dumps({"rendered": str(out_path), "policy": args.policy, "samples": args.samples}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
