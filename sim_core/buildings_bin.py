"""Binary batched 3D building geometry packer (EMADBLD1).

Encodes Polygon and MultiPolygon buildings (preserving courtyard holes via
Constrained Delaunay Triangulation) into tightly packed typed arrays for
single-draw-call WebGL rendering in Three.js.
"""
from __future__ import annotations

import json
import math
import struct
from typing import Any, Iterable

import numpy as np
import shapely
from shapely.errors import GEOSException
from shapely.geometry import MultiPolygon, Polygon
from shapely.geometry.polygon import orient

MAGIC = b"EMADBLD1"
VERSION = 1
HEADER_STRUCT = struct.Struct("<8s6I")  # magic, version, buildingCount, vertexCount, indexCount, edgeVertexCount, metaLen

PROVENANCE_CODE: dict[str, int] = {
    "source-tag": 0,
    "derived-from-levels": 1,
    "levels": 1,
    "derived-from-ghs-obat": 2,
    "ghs-obat": 2,
    "synthetic/derived": 3,
    "derived": 3,
}


def provenance_code(origin: str | None) -> int:
    if not origin:
        return 3
    return PROVENANCE_CODE.get(str(origin).strip().lower(), 3)


def _iter_polygons(geom: Any) -> Iterable[Polygon]:
    if geom is None or getattr(geom, "is_empty", True):
        return
    if isinstance(geom, Polygon):
        yield geom
    elif isinstance(geom, MultiPolygon):
        for g in geom.geoms:
            if isinstance(g, Polygon) and not g.is_empty:
                yield g


def _is_convex_ccw(pts: list[tuple[float, float]]) -> bool:
    n = len(pts)
    if n < 3:
        return False
    for i in range(n):
        x0, y0 = pts[i]
        x1, y1 = pts[(i + 1) % n]
        x2, y2 = pts[(i + 2) % n]
        if (x1 - x0) * (y2 - y1) - (y1 - y0) * (x2 - x1) <= 1e-9:
            return False
    return True


def _triangulate_roof(poly: Polygon) -> list[tuple[tuple[float, float], tuple[float, float], tuple[float, float]]]:
    """Return CCW triangles in (east, north) covering `poly` (preserving courtyard holes)."""
    oriented = orient(poly, sign=1.0)
    ext = [(float(p[0]), float(p[1])) for p in list(oriented.exterior.coords)[:-1]]
    if len(ext) < 3:
        return []
    if not oriented.interiors and len(ext) <= 8 and _is_convex_ccw(ext):
        p0 = ext[0]
        return [(p0, ext[i], ext[i + 1]) for i in range(1, len(ext) - 1)]

    tris: list[tuple[tuple[float, float], tuple[float, float], tuple[float, float]]] = []
    try:
        cdt = shapely.constrained_delaunay_triangles(oriented)
    except GEOSException:
        repaired = shapely.make_valid(oriented)
        polygons = [repaired] if isinstance(repaired, Polygon) else [
            g for g in getattr(repaired, "geoms", ()) if isinstance(g, Polygon)
        ]
        for sub in polygons:
            sub_o = orient(sub, sign=1.0)
            try:
                sub_cdt = shapely.constrained_delaunay_triangles(sub_o)
            except GEOSException:
                continue
            for tri in getattr(sub_cdt, "geoms", ()):
                if tri.area <= 1e-6 or not sub_o.covers(tri.representative_point()):
                    continue
                coords = list(tri.exterior.coords)[:-1]
                if len(coords) != 3:
                    continue
                a, b, c = ((float(coords[k][0]), float(coords[k][1])) for k in range(3))
                if (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) < 0.0:
                    b, c = c, b
                tris.append((a, b, c))
        return tris
    for tri in getattr(cdt, "geoms", ()):
        if tri.area <= 1e-6:
            continue
        if not oriented.covers(tri.representative_point()):
            continue
        coords = list(tri.exterior.coords)[:-1]
        if len(coords) != 3:
            continue
        a = (float(coords[0][0]), float(coords[0][1]))
        b = (float(coords[1][0]), float(coords[1][1]))
        c = (float(coords[2][0]), float(coords[2][1]))
        cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        if cross < 0.0:
            b, c = c, b
        tris.append((a, b, c))
    return tris


def encode_buildings_bin(records: Iterable[Any], *, max_buildings: int = 50_000) -> bytes:
    """Pack BuildingRecord or dict entries into an aligned EMADBLD1 binary blob."""
    rec_list = list(records)
    if len(rec_list) > max_buildings:
        rec_list.sort(
            key=lambda b: (
                float(b.get("heightM", 10.0) if isinstance(b, dict) else b.height_m) * 4.0
                + math.sqrt(
                    max(
                        float(
                            b.get("area", b["geometry"].area if isinstance(b.get("geometry"), (Polygon, MultiPolygon)) else 0.0)
                            if isinstance(b, dict)
                            else b.geometry_enu.area
                        ),
                        1.0,
                    )
                )
            ),
            reverse=True,
        )
        rec_list = rec_list[:max_buildings]

    pos_chunks: list[np.ndarray] = []
    norm_chunks: list[np.ndarray] = []
    attr_chunks: list[np.ndarray] = []
    prov_chunks: list[np.ndarray] = []
    idx_chunks: list[np.ndarray] = []
    edge_chunks: list[np.ndarray] = []
    meta: list[dict[str, Any]] = []

    v_offset = 0
    for rec in rec_list:
        b_idx = len(meta)
        if isinstance(rec, dict):
            geom = rec["geometry"]
            base_up = float(rec.get("baseUp", 0.0))
            h_m = float(rec.get("heightM", 10.0))
            origin = str(rec.get("origin", "synthetic/derived"))
            sid = str(rec.get("id", f"b-{b_idx}"))
        else:
            geom = rec.geometry_enu
            base_up = float(rec.ground_up_m)
            h_m = float(rec.height_m)
            origin = str(rec.height_origin)
            sid = str(rec.source_id)

        if not (math.isfinite(base_up) and math.isfinite(h_m) and h_m > 0.1):
            continue

        polys = list(_iter_polygons(geom))
        if not polys:
            continue

        prov = provenance_code(origin)
        roof_up = base_up + h_m
        b_positions: list[float] = []
        b_normals: list[float] = []
        b_attrs: list[float] = []
        b_indices: list[int] = []
        b_edges: list[float] = []
        local_v = 0

        for poly in polys:
            oriented = orient(poly, sign=1.0)
            rings = [oriented.exterior, *oriented.interiors]
            for ring in rings:
                coords = list(ring.coords)
                if len(coords) < 4:
                    continue
                wall_u = 0.0
                for i in range(len(coords) - 1):
                    e0, n0 = float(coords[i][0]), float(coords[i][1])
                    e1, n1 = float(coords[i + 1][0]), float(coords[i + 1][1])
                    seg_len = math.hypot(e1 - e0, n1 - n0)
                    if seg_len < 1e-4:
                        continue
                    nx = (n1 - n0) / seg_len
                    nz = (e1 - e0) / seg_len
                    u0 = wall_u
                    u1 = wall_u + seg_len
                    wall_u = u1

                    base_idx = v_offset + local_v
                    b_positions.extend([
                        e0, base_up, -n0,
                        e1, base_up, -n1,
                        e1, roof_up, -n1,
                        e0, roof_up, -n0,
                    ])
                    b_normals.extend([
                        nx, 0.0, nz,
                        nx, 0.0, nz,
                        nx, 0.0, nz,
                        nx, 0.0, nz,
                    ])
                    b_attrs.extend([
                        base_up, h_m, u0, float(b_idx),
                        base_up, h_m, u1, float(b_idx),
                        base_up, h_m, u1, float(b_idx),
                        base_up, h_m, u0, float(b_idx),
                    ])
                    b_indices.extend([
                        base_idx, base_idx + 1, base_idx + 2,
                        base_idx, base_idx + 2, base_idx + 3,
                    ])
                    local_v += 4

                    edge_y = roof_up + 0.08
                    b_edges.extend([e0, edge_y, -n0, e1, edge_y, -n1])

            for a, b, c in _triangulate_roof(oriented):
                base_idx = v_offset + local_v
                b_positions.extend([
                    a[0], roof_up, -a[1],
                    b[0], roof_up, -b[1],
                    c[0], roof_up, -c[1],
                ])
                b_normals.extend([0.0, 1.0, 0.0] * 3)
                b_attrs.extend([
                    base_up, h_m, -1.0, float(b_idx),
                    base_up, h_m, -1.0, float(b_idx),
                    base_up, h_m, -1.0, float(b_idx),
                ])
                b_indices.extend([base_idx, base_idx + 1, base_idx + 2])
                local_v += 3

        if local_v == 0:
            continue

        pos_arr = np.asarray(b_positions, dtype="<f4")
        norm_arr = np.asarray(b_normals, dtype="<f4")
        attr_arr = np.asarray(b_attrs, dtype="<f4")
        idx_arr = np.asarray(b_indices, dtype="<u4")
        prov_arr = np.full(local_v, prov, dtype=np.uint8)
        edge_arr = np.asarray(b_edges, dtype="<f4")

        pos_chunks.append(pos_arr)
        norm_chunks.append(norm_arr)
        attr_chunks.append(attr_arr)
        prov_chunks.append(prov_arr)
        idx_chunks.append(idx_arr)
        if edge_arr.size:
            edge_chunks.append(edge_arr)

        cent = geom.centroid
        meta.append(
            {
                "id": sid,
                "cx": round(float(cent.x), 2),
                "cy": round(float(roof_up), 2),
                "cz": round(float(-cent.y), 2),
                "h": round(float(h_m), 2),
                "base": round(float(base_up), 2),
                "prov": prov,
                "area": round(float(geom.area), 1),
            }
        )
        v_offset += local_v

    positions_bin = np.concatenate(pos_chunks).tobytes() if pos_chunks else b""
    normals_bin = np.concatenate(norm_chunks).tobytes() if norm_chunks else b""
    attrs_bin = np.concatenate(attr_chunks).tobytes() if attr_chunks else b""
    prov_all = np.concatenate(prov_chunks) if prov_chunks else np.empty(0, dtype=np.uint8)
    prov_pad = (-prov_all.size) & 3
    prov_bin = prov_all.tobytes() + (b"\x00" * prov_pad)
    indices_all = np.concatenate(idx_chunks) if idx_chunks else np.empty(0, dtype="<u4")
    indices_bin = indices_all.tobytes()
    edges_all = np.concatenate(edge_chunks) if edge_chunks else np.empty(0, dtype="<f4")
    edges_bin = edges_all.tobytes()
    meta_bin = json.dumps(meta, separators=(",", ":")).encode("utf-8")

    vertex_count = int(prov_all.size)
    index_count = int(indices_all.size)
    edge_vertex_count = int(edges_all.size // 3)
    header = HEADER_STRUCT.pack(
        MAGIC,
        VERSION,
        len(meta),
        vertex_count,
        index_count,
        edge_vertex_count,
        len(meta_bin),
    )
    return b"".join([header, positions_bin, normals_bin, attrs_bin, prov_bin, indices_bin, edges_bin, meta_bin])


def decode_buildings_bin_header(raw: bytes) -> dict[str, int]:
    """Parse and validate an EMADBLD1 header and verify exact buffer length."""
    if len(raw) < HEADER_STRUCT.size:
        raise ValueError("EMADBLD1 buffer smaller than 32-byte header")
    magic, version, b_count, v_count, i_count, e_count, meta_len = HEADER_STRUCT.unpack_from(raw, 0)
    if magic != MAGIC:
        raise ValueError(f"Invalid magic: {magic!r}")
    if version != VERSION:
        raise ValueError(f"Unsupported EMADBLD1 version: {version}")
    prov_bytes = v_count + ((-v_count) & 3)
    expected = (
        HEADER_STRUCT.size
        + v_count * 12
        + v_count * 12
        + v_count * 16
        + prov_bytes
        + i_count * 4
        + e_count * 12
        + meta_len
    )
    if len(raw) != expected:
        raise ValueError(f"EMADBLD1 size mismatch: expected {expected} bytes, got {len(raw)}")
    return {
        "version": version,
        "buildingCount": b_count,
        "vertexCount": v_count,
        "indexCount": i_count,
        "edgeVertexCount": e_count,
        "metaJsonLength": meta_len,
    }
