"""Headless Blender asset preparation script for EMAD 3D simulation packs.

Run strictly inside Blender's isolated Python runtime:
    blender --background --factory-startup --python tools/blender-worker/prep_asset.py -- \
        --input path/to/source.blend --role radar --output tmp/blender_out/radar.glb

Performs:
1. Imports .blend / .glb / .gltf / .obj / .fbx into a clean scene.
2. Normalizes scale to match target real-world meters from specs/sim_assets_spec.json.
3. Aligns forward orientation to +Z (glTF/Three.js convention) and sets pivot
   ('ground' -> minY = 0, or 'center' -> bounding-box center at origin).
4. Preserves named articulated sub-nodes (dish, turret, launcher_rack, rotor).
5. Enforces triangle budget via non-destructive Decimate when exceeding profile cap.
6. Exports binary glTF (.glb) with packed PBR textures and optional chaining to
   EMAD's @emad/asset-pipeline normalizer.
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
from pathlib import Path

try:
    import bpy  # type: ignore
    from mathutils import Vector  # type: ignore
except ImportError as exc:  # pragma: no cover - only runs inside Blender
    raise SystemExit(
        "prep_asset.py must be invoked via Blender (`blender --background --python ...`)."
    ) from exc


DEFAULT_SPEC_PATH = Path(__file__).resolve().parent / "specs" / "sim_assets_spec.json"


def parse_args(argv: list[str]) -> argparse.Namespace:
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    parser = argparse.ArgumentParser(description="EMAD headless Blender asset normalizer")
    parser.add_argument("--input", required=True, help="Input .blend, .glb, .gltf, .fbx, or .obj file")
    parser.add_argument("--role", required=True, help="Role key from specs/sim_assets_spec.json")
    parser.add_argument("--output", required=True, help="Output .glb path")
    parser.add_argument("--spec", default=str(DEFAULT_SPEC_PATH), help="Path to sim_assets_spec.json")
    parser.add_argument(
        "--rotate-z-deg",
        type=float,
        default=0.0,
        help="Optional yaw rotation in degrees before pivot/scale normalization to align forward to +Z",
    )
    parser.add_argument(
        "--chain-emad-pipeline",
        action="store_true",
        help="Run apps/emad-asset-pipeline normalize after GLB export",
    )
    return parser.parse_args(argv)


def clear_scene() -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)


def import_source(path: Path) -> None:
    ext = path.suffix.lower()
    if ext == ".blend":
        bpy.ops.wm.open_mainfile(filepath=str(path))
        # Remove lights/cameras so only model hierarchy is exported
        for obj in list(bpy.data.objects):
            if obj.type in {"CAMERA", "LIGHT", "LIGHT_PROBE"}:
                bpy.data.objects.remove(obj, do_unlink=True)
    elif ext in {".glb", ".gltf"}:
        bpy.ops.import_scene.gltf(filepath=str(path))
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=str(path))
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=str(path))
    else:
        raise ValueError(f"Unsupported input format: {ext}")


def mesh_objects() -> list:
    return [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]


def world_bounds(objs: list) -> tuple[Vector, Vector]:
    min_v = Vector((math.inf, math.inf, math.inf))
    max_v = Vector((-math.inf, -math.inf, -math.inf))
    for obj in objs:
        for corner in obj.bound_box:
            wc = obj.matrix_world @ Vector(corner)
            min_v.x = min(min_v.x, wc.x)
            min_v.y = min(min_v.y, wc.y)
            min_v.z = min(min_v.z, wc.z)
            max_v.x = max(max_v.x, wc.x)
            max_v.y = max(max_v.y, wc.y)
            max_v.z = max(max_v.z, wc.z)
    return min_v, max_v


def count_triangles(objs: list) -> int:
    depsgraph = bpy.context.evaluated_depsgraph_get()
    total = 0
    for obj in objs:
        eval_obj = obj.evaluated_get(depsgraph)
        mesh = eval_obj.to_mesh()
        mesh.calc_loop_triangles()
        total += len(mesh.loop_triangles)
        eval_obj.to_mesh_clear()
    return total


def normalize_hierarchy(role_spec: dict, profile_spec: dict, rotate_z_deg: float) -> dict:
    meshes = mesh_objects()
    if not meshes:
        raise RuntimeError("No mesh objects found in input scene.")

    # Create a single clean root empty so articulated children keep local pivots
    root = bpy.data.objects.new("emad_asset_root", None)
    bpy.context.scene.collection.objects.link(root)
    top_level = [obj for obj in bpy.context.scene.objects if obj.parent is None and obj is not root]
    for obj in top_level:
        obj.parent = root

    if abs(rotate_z_deg) > 1e-4:
        root.rotation_euler.z += math.radians(rotate_z_deg)
        bpy.context.view_layer.update()

    # Scale uniformly to match primary lengthZ (Blender Y depth maps to glTF Z)
    min_v, max_v = world_bounds(meshes)
    size = max_v - min_v
    target = role_spec.get("targetMeters", {})
    target_len = float(target.get("lengthZ", 0.0))
    target_h = float(target.get("heightY", 0.0))
    current_max = max(size.x, size.y, size.z, 1e-6)
    if target_len > 0.0 and size.y > 1e-5:
        scale_factor = target_len / size.y
    elif target_h > 0.0 and size.z > 1e-5:
        scale_factor = target_h / size.z
    else:
        scale_factor = 1.0 / current_max

    root.scale = (scale_factor, scale_factor, scale_factor)
    bpy.context.view_layer.update()

    # Center XY and apply ground vs center pivot (Blender +Z is Up -> glTF +Y)
    min_v, max_v = world_bounds(meshes)
    cx = (min_v.x + max_v.x) * 0.5
    cy = (min_v.y + max_v.y) * 0.5
    cz = min_v.z if role_spec.get("pivot", "ground") == "ground" else (min_v.z + max_v.z) * 0.5
    root.location.x -= cx
    root.location.y -= cy
    root.location.z -= cz
    bpy.context.view_layer.update()

    # Enforce triangle budget via Decimate modifier when above profile limit
    max_tris = int(profile_spec.get("maxTriangles", 15000))
    tris_before = count_triangles(meshes)
    if tris_before > max_tris and tris_before > 0:
        ratio = max(0.08, (max_tris * 0.92) / float(tris_before))
        for obj in meshes:
            mod = obj.modifiers.new(name="EMAD_Decimate", type="DECIMATE")
            mod.decimate_type = "COLLAPSE"
            mod.ratio = ratio
        bpy.context.view_layer.update()
    tris_after = count_triangles(meshes)

    articulated_found = []
    expected_nodes = set(role_spec.get("articulatedNodes", []))
    for obj in bpy.context.scene.objects:
        low = obj.name.lower()
        for expected in expected_nodes:
            if expected in low and expected not in articulated_found:
                articulated_found.append(expected)

    min_f, max_f = world_bounds(meshes)
    final_size = max_f - min_f
    return {
        "trianglesBefore": tris_before,
        "trianglesAfter": tris_after,
        "dimensionsMeters": {
            "widthX": round(final_size.x, 3),
            "heightY": round(final_size.z, 3),
            "lengthZ": round(final_size.y, 3),
        },
        "articulatedNodesFound": articulated_found,
    }


def export_glb(output_path: Path) -> None:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(output_path),
        export_format="GLB",
        export_yup=True,
        export_apply=True,
        export_texcoords=True,
        export_normals=True,
        export_materials="EXPORT",
        export_cameras=False,
        export_lights=False,
    )


def main() -> int:
    args = parse_args(sys.argv)
    spec_doc = json.loads(Path(args.spec).read_text(encoding="utf-8"))
    if args.role not in spec_doc["roles"]:
        raise SystemExit(f"Unknown role '{args.role}'. Available: {', '.join(spec_doc['roles'])}")
    role_spec = spec_doc["roles"][args.role]
    profile_name = role_spec["profile"]
    profile_spec = spec_doc["profiles"][profile_name]

    clear_scene()
    import_source(Path(args.input).resolve())
    report = normalize_hierarchy(role_spec, profile_spec, args.rotate_z_deg)
    out_path = Path(args.output).resolve()
    export_glb(out_path)

    report["role"] = args.role
    report["profile"] = profile_name
    report["output"] = str(out_path)
    print(json.dumps(report, indent=2))

    if args.chain_emad_pipeline:
        repo_root = Path(__file__).resolve().parents[2]
        cli_js = repo_root / "apps" / "emad-asset-pipeline" / "dist" / "src" / "cli.js"
        cmd = [
            "node",
            str(cli_js),
            "normalize",
            "--input",
            str(out_path),
            "--slug",
            args.role,
            "--name",
            args.role.replace("_", " ").title(),
            "--profile",
            profile_name,
        ]
        subprocess.run(cmd, cwd=str(repo_root), check=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
