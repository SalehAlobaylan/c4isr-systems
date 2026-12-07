"""OSM Road-Network Disruption & Emergency-Response Detour Analyzer.

Builds a lightweight topologically snapped road graph from an
``EnvironmentModel``'s retained OSM road geometries and evaluates both:
  1. Pre-existing real-world ``PUBLIC_EVIDENCE`` hazard closures / slowdowns
     (EONET floods, USGS seismic disruptions, GDACS alerts, FIRMS fire perimeters)
  2. Compound falling intercept debris impacts on top of active road hazards
using pure-Python ``heapq`` Dijkstra with zero external graph dependencies.
"""
from __future__ import annotations

from dataclasses import dataclass
import heapq
import math
from typing import Any, Iterable

import numpy as np
from shapely.geometry import LineString, Point, Polygon

from .environment import EnvironmentModel

# Conservative urban speed assumptions (m/s) by OSM highway class (explicitly derived)
ROAD_SPEED_MPS: dict[str, float] = {
    "motorway": 27.8,
    "trunk": 22.2,
    "primary": 16.7,
    "secondary": 13.9,
    "tertiary": 11.1,
    "residential": 8.3,
    "unclassified": 9.7,
}


@dataclass(frozen=True)
class _RoadEdge:
    edge_id: int
    u: int
    v: int
    length_m: float
    travel_s: float
    source_id: str
    highway: str
    name: str
    mid_e: float
    mid_n: float
    p0: tuple[float, float]
    p1: tuple[float, float]


class RoadImpactAnalyzer:
    """Fast OSM road disruption & emergency detour scorer built directly from EnvironmentModel."""

    def __init__(self, env: EnvironmentModel, *, snap_m: float = 28.0) -> None:
        self.env = env
        self.snap_m = float(snap_m)
        self.nodes: list[tuple[float, float]] = []
        self.edges: list[_RoadEdge] = []
        self.adj: dict[int, list[tuple[int, int]]] = {}  # node -> [(neighbor, edge_id)]
        self._node_grid: dict[tuple[int, int], int] = {}
        self._build_graph()

    def _get_or_add_node(self, e: float, n: float) -> int:
        key = (int(round(e / self.snap_m)), int(round(n / self.snap_m)))
        existing = self._node_grid.get(key)
        if existing is not None:
            return existing
        nid = len(self.nodes)
        self.nodes.append((e, n))
        self._node_grid[key] = nid
        self.adj[nid] = []
        return nid

    def _build_graph(self) -> None:
        eid = 0
        for road in self.env.roads:
            geom = road.geometry_enu
            if geom.geom_type == "LineString":
                lines = [geom]
            elif geom.geom_type == "MultiLineString":
                lines = list(geom.geoms)
            else:
                continue
            hw = str(road.highway or "unclassified")
            name = str(getattr(road, "name", "") or "")
            spd = ROAD_SPEED_MPS.get(hw, 10.0)
            for line in lines:
                coords = list(line.coords)
                if len(coords) < 2:
                    continue
                prev_e, prev_n = float(coords[0][0]), float(coords[0][1])
                u = self._get_or_add_node(prev_e, prev_n)
                acc_len = 0.0
                for k in range(1, len(coords)):
                    ce, cn = float(coords[k][0]), float(coords[k][1])
                    seg = math.hypot(ce - prev_e, cn - prev_n)
                    acc_len += seg
                    is_last = k == len(coords) - 1
                    if is_last or acc_len >= 180.0:
                        v = self._get_or_add_node(ce, cn)
                        if u != v and acc_len >= 4.0:
                            pe, pn = self.nodes[u]
                            qe, qn = self.nodes[v]
                            edge = _RoadEdge(
                                edge_id=eid,
                                u=u,
                                v=v,
                                length_m=acc_len,
                                travel_s=acc_len / spd,
                                source_id=road.source_id,
                                highway=hw,
                                name=name,
                                mid_e=0.5 * (pe + qe),
                                mid_n=0.5 * (pn + qn),
                                p0=(pe, pn),
                                p1=(qe, qn),
                            )
                            self.edges.append(edge)
                            self.adj[u].append((v, eid))
                            self.adj[v].append((u, eid))
                            eid += 1
                            u = v
                            acc_len = 0.0
                    prev_e, prev_n = ce, cn

        self._edge_mid_e = np.array([e.mid_e for e in self.edges], dtype=np.float64) if self.edges else np.zeros(0)
        self._edge_mid_n = np.array([e.mid_n for e in self.edges], dtype=np.float64) if self.edges else np.zeros(0)
        self._node_e = np.array([p[0] for p in self.nodes], dtype=np.float64) if self.nodes else np.zeros(0)
        self._node_n = np.array([p[1] for p in self.nodes], dtype=np.float64) if self.nodes else np.zeros(0)
        self._main_nodes = self._largest_component()

    def _largest_component(self) -> list[int]:
        if not self.nodes:
            return []
        visited = [False] * len(self.nodes)
        best: list[int] = []
        for start in range(len(self.nodes)):
            if visited[start] or not self.adj.get(start):
                continue
            comp = []
            stack = [start]
            visited[start] = True
            while stack:
                u = stack.pop()
                comp.append(u)
                for nb, _ in self.adj[u]:
                    if not visited[nb]:
                        visited[nb] = True
                        stack.append(nb)
            if len(comp) > len(best):
                best = comp
        return best

    def _nearest_main_node(self, east: float, north: float) -> int | None:
        if not self._main_nodes:
            return None
        idx = np.asarray(self._main_nodes, dtype=np.int32)
        d2 = (self._node_e[idx] - east) ** 2 + (self._node_n[idx] - north) ** 2
        return int(idx[int(np.argmin(d2))])

    def _shortest_path_s(
        self,
        start: int,
        goal: int,
        blocked_edges: set[int],
        speed_scales: dict[int, float] | None = None,
    ) -> float | None:
        if start == goal:
            return 0.0
        dist: dict[int, float] = {start: 0.0}
        heap: list[tuple[float, int]] = [(0.0, start)]
        while heap:
            d, u = heapq.heappop(heap)
            if u == goal:
                return d
            if d > dist.get(u, float("inf")) + 1e-6:
                continue
            for nb, eid in self.adj[u]:
                if eid in blocked_edges:
                    continue
                scale = speed_scales.get(eid, 1.0) if speed_scales else 1.0
                if scale <= 0.01:
                    continue
                nd = d + self.edges[eid].travel_s / scale
                if nd < dist.get(nb, float("inf")):
                    dist[nb] = nd
                    heapq.heappush(heap, (nd, nb))
        return None

    def pre_existing_hazard_closures(
        self,
        world_hazards: Iterable[Any] | None,
    ) -> tuple[set[int], dict[int, float], list[str]]:
        """Map active real-world hazard footprints (floods, quakes, fires) onto OSM road edges."""
        blocked: set[int] = set()
        speed_scales: dict[int, float] = {}
        titles: list[str] = []
        if not self.edges or not world_hazards:
            return blocked, speed_scales, titles

        for hz in world_hazards:
            blocks = getattr(hz, "blocks_roads", False)
            if not blocks:
                continue
            center = getattr(hz, "center_enu", None)
            poly_pts = getattr(hz, "polygon_enu", None) or []
            radius = float(getattr(hz, "radius_m", 350.0))
            passable = bool(getattr(hz, "road_passable", True))
            scale = max(0.0, min(1.0, float(getattr(hz, "road_speed_scale", 1.0))))
            title = str(getattr(hz, "title", "") or getattr(hz, "kind", "hazard"))

            poly = Polygon(poly_pts) if len(poly_pts) >= 3 else None
            if poly is not None and not poly.is_valid:
                poly = poly.buffer(0)

            if poly is not None and not poly.is_empty:
                minx, miny, maxx, maxy = poly.bounds
                pad = 160.0
                cand = np.nonzero(
                    (self._edge_mid_e >= minx - pad)
                    & (self._edge_mid_e <= maxx + pad)
                    & (self._edge_mid_n >= miny - pad)
                    & (self._edge_mid_n <= maxy + pad)
                )[0]
                hit_any = False
                for ei in cand:
                    ed = self.edges[int(ei)]
                    if poly.intersects(LineString([ed.p0, ed.p1])):
                        hit_any = True
                        if not passable or scale <= 0.05:
                            blocked.add(int(ei))
                        else:
                            speed_scales[int(ei)] = min(speed_scales.get(int(ei), 1.0), scale)
                if hit_any:
                    titles.append(title)
            elif center is not None and len(center) >= 2:
                ce, cn = float(center[0]), float(center[1])
                pad = radius + 160.0
                cand = np.nonzero(
                    (self._edge_mid_e >= ce - pad)
                    & (self._edge_mid_e <= ce + pad)
                    & (self._edge_mid_n >= cn - pad)
                    & (self._edge_mid_n <= cn + pad)
                )[0]
                r2 = radius * radius
                hit_any = False
                for ei in cand:
                    ed = self.edges[int(ei)]
                    x0, y0 = ed.p0
                    x1, y1 = ed.p1
                    dx, dy = x1 - x0, y1 - y0
                    l2 = dx * dx + dy * dy
                    if l2 < 1e-6:
                        d2 = (ce - x0) ** 2 + (cn - y0) ** 2
                    else:
                        t = max(0.0, min(1.0, ((ce - x0) * dx + (cn - y0) * dy) / l2))
                        d2 = (ce - (x0 + t * dx)) ** 2 + (cn - (y0 + t * dy)) ** 2
                    if d2 <= r2:
                        hit_any = True
                        if not passable or scale <= 0.05:
                            blocked.add(int(ei))
                        else:
                            speed_scales[int(ei)] = min(speed_scales.get(int(ei), 1.0), scale)
                if hit_any:
                    titles.append(title)

        return blocked, speed_scales, titles

    def evaluate_debris_impact(
        self,
        impact_east: np.ndarray,
        impact_north: np.ndarray,
        hazardous_mask: np.ndarray | None = None,
        *,
        block_radius_m: float = 36.0,
        protected_center: tuple[float, float] | None = None,
        world_hazards: Iterable[Any] | None = None,
    ) -> dict[str, Any]:
        """Compute blocked road segments, km, and compound emergency detour delay."""
        hz_blocked, hz_scales, hz_titles = self.pre_existing_hazard_closures(world_hazards)

        e_arr = np.asarray(impact_east, dtype=np.float64).ravel() if len(impact_east) > 0 else np.zeros(0)
        n_arr = np.asarray(impact_north, dtype=np.float64).ravel() if len(impact_north) > 0 else np.zeros(0)
        if hazardous_mask is not None and len(e_arr) > 0:
            hz = np.asarray(hazardous_mask, dtype=bool).ravel()
            e_arr = e_arr[hz]
            n_arr = n_arr[hz]

        if not self.edges or (len(e_arr) == 0 and not hz_blocked and not hz_scales):
            return {
                "derivation": "derived/osm-road-graph-dijkstra",
                "blockedEdgeCount": 0,
                "debrisBlockedEdgeCount": 0,
                "hazardBlockedEdgeCount": 0,
                "hazardSlowedEdgeCount": 0,
                "blockedRoadKm": 0.0,
                "hazardBlockedRoadKm": 0.0,
                "affectedArterials": [],
                "activeHazardTitles": [],
                "baselineEmergencyS": None,
                "preIncidentHazardEmergencyS": None,
                "detourEmergencyS": None,
                "emergencyDetourDelayS": 0.0,
                "compoundDetourDelayS": 0.0,
                "routeSevered": False,
                "compoundRouteSevered": False,
            }

        debris_blocked: set[int] = set()
        if len(e_arr) > 0:
            pad = float(block_radius_m) + 120.0
            emin, emax = float(np.min(e_arr)) - pad, float(np.max(e_arr)) + pad
            nmin, nmax = float(np.min(n_arr)) - pad, float(np.max(n_arr)) + pad
            cand_idx = np.nonzero(
                (self._edge_mid_e >= emin)
                & (self._edge_mid_e <= emax)
                & (self._edge_mid_n >= nmin)
                & (self._edge_mid_n <= nmax)
            )[0]

            r2 = float(block_radius_m) ** 2
            for ei in cand_idx:
                ed = self.edges[int(ei)]
                x0, y0 = ed.p0
                x1, y1 = ed.p1
                dx, dy = x1 - x0, y1 - y0
                l2 = dx * dx + dy * dy
                if l2 < 1e-6:
                    d2 = (e_arr - x0) ** 2 + (n_arr - y0) ** 2
                else:
                    t = np.clip(((e_arr - x0) * dx + (n_arr - y0) * dy) / l2, 0.0, 1.0)
                    d2 = (e_arr - (x0 + t * dx)) ** 2 + (n_arr - (y0 + t * dy)) ** 2
                if float(np.min(d2)) <= r2:
                    debris_blocked.add(int(ei))

        combined_blocked = debris_blocked | hz_blocked
        debris_km = sum(self.edges[ei].length_m for ei in debris_blocked) / 1000.0
        hazard_km = sum(self.edges[ei].length_m for ei in hz_blocked) / 1000.0
        combined_km = sum(self.edges[ei].length_m for ei in combined_blocked) / 1000.0

        arterials = sorted(
            {
                self.edges[ei].name or self.edges[ei].highway
                for ei in combined_blocked
                if self.edges[ei].highway in ("motorway", "trunk", "primary", "secondary")
            }
        )[:8]

        if len(e_arr) > 0:
            cx, cy = float(np.mean(e_arr)), float(np.mean(n_arr))
        elif hz_blocked:
            idx_list = list(hz_blocked)
            cx = float(np.mean([self.edges[i].mid_e for i in idx_list]))
            cy = float(np.mean([self.edges[i].mid_n for i in idx_list]))
        else:
            cx = 0.5 * (self.env.east_min + self.env.east_max)
            cy = 0.5 * (self.env.north_min + self.env.north_max)

        target_e, target_n = protected_center if protected_center is not None else (cx, cy)
        span_e = self.env.east_max - self.env.east_min
        span_n = self.env.north_max - self.env.north_min

        dir_e = cx - target_e
        dir_n = cy - target_n
        d_mag = math.hypot(dir_e, dir_n)
        if d_mag < 100.0:
            dir_e, dir_n, d_mag = -1.0, -1.0, math.sqrt(2.0)
        origin_e = cx + (dir_e / d_mag) * min(1800.0, 0.30 * span_e)
        origin_n = cy + (dir_n / d_mag) * min(1800.0, 0.30 * span_n)

        start_node = self._nearest_main_node(origin_e, origin_n)
        goal_node = self._nearest_main_node(target_e, target_n)

        base_s = None
        pre_hazard_s = None
        detour_s = None
        delay_s = 0.0
        compound_delay_s = 0.0
        severed = False
        compound_severed = False

        if start_node is not None and goal_node is not None and start_node != goal_node:
            base_s = self._shortest_path_s(start_node, goal_node, set())
            if base_s is not None:
                if hz_blocked or hz_scales:
                    pre_hazard_s = self._shortest_path_s(start_node, goal_node, hz_blocked, hz_scales)
                else:
                    pre_hazard_s = base_s

                if combined_blocked or hz_scales:
                    detour_s = self._shortest_path_s(start_node, goal_node, combined_blocked, hz_scales)
                    if detour_s is None:
                        severed = True
                        compound_severed = True
                        compound_delay_s = round(max(180.0, base_s * 1.5), 1)
                        delay_s = compound_delay_s
                    else:
                        compound_delay_s = round(max(0.0, detour_s - base_s), 1)
                        ref_s = pre_hazard_s if pre_hazard_s is not None else base_s
                        delay_s = round(max(0.0, detour_s - ref_s), 1)
                else:
                    detour_s = base_s

        return {
            "derivation": "derived/osm-road-graph-dijkstra",
            "blockedEdgeCount": len(combined_blocked),
            "debrisBlockedEdgeCount": len(debris_blocked),
            "hazardBlockedEdgeCount": len(hz_blocked),
            "hazardSlowedEdgeCount": len(hz_scales),
            "blockedRoadKm": round(combined_km, 3),
            "debrisBlockedRoadKm": round(debris_km, 3),
            "hazardBlockedRoadKm": round(hazard_km, 3),
            "affectedArterials": arterials,
            "activeHazardTitles": sorted(set(hz_titles))[:6],
            "baselineEmergencyS": round(base_s, 1) if base_s is not None else None,
            "preIncidentHazardEmergencyS": round(pre_hazard_s, 1) if pre_hazard_s is not None else None,
            "detourEmergencyS": round(detour_s, 1) if detour_s is not None else None,
            "emergencyDetourDelayS": delay_s,
            "compoundDetourDelayS": compound_delay_s,
            "routeSevered": severed,
            "compoundRouteSevered": compound_severed,
        }

    def export_network_graph(self, *, max_edges: int = 2400) -> dict[str, Any]:
        """Export bounded WGS84 + ENU road graph and emergency corridor pairs for client outage solver."""
        priority = {"motorway": 5, "trunk": 4, "primary": 3, "secondary": 2, "tertiary": 1}
        if len(self.edges) > max_edges:
            kept_edges = sorted(
                self.edges,
                key=lambda ed: (priority.get(ed.highway, 0), ed.length_m),
                reverse=True,
            )[:max_edges]
        else:
            kept_edges = list(self.edges)

        node_ids: set[int] = set()
        for ed in kept_edges:
            node_ids.add(ed.u)
            node_ids.add(ed.v)

        ordered_nodes = sorted(node_ids)
        # Find largest connected component among kept_edges so exported corridor pairs are always connected
        adj_kept: dict[int, list[int]] = {}
        for ed in kept_edges:
            adj_kept.setdefault(ed.u, []).append(ed.v)
            adj_kept.setdefault(ed.v, []).append(ed.u)
        visited: set[int] = set()
        largest_comp: list[int] = []
        for seed in ordered_nodes:
            if seed in visited:
                continue
            comp: list[int] = []
            stack = [seed]
            visited.add(seed)
            while stack:
                cur = stack.pop()
                comp.append(cur)
                for nb in adj_kept.get(cur, ()):
                    if nb not in visited:
                        visited.add(nb)
                        stack.append(nb)
            if len(comp) > len(largest_comp):
                largest_comp = comp

        remap = {old: idx for idx, old in enumerate(ordered_nodes)}
        e_arr = np.array([self.nodes[nid][0] for nid in ordered_nodes], dtype=np.float64) if ordered_nodes else np.zeros(0)
        n_arr = np.array([self.nodes[nid][1] for nid in ordered_nodes], dtype=np.float64) if ordered_nodes else np.zeros(0)
        lon_arr, lat_arr = self.env.enu_to_lonlat_fast(e_arr, n_arr) if ordered_nodes else (np.zeros(0), np.zeros(0))

        nodes_out = [
            {
                "id": remap[nid],
                "east": round(float(e_arr[k]), 2),
                "north": round(float(n_arr[k]), 2),
                "lon": round(float(lon_arr[k]), 6),
                "lat": round(float(lat_arr[k]), 6),
            }
            for k, nid in enumerate(ordered_nodes)
        ]
        edges_out = [
            {
                "id": ed.edge_id,
                "u": remap[ed.u],
                "v": remap[ed.v],
                "lengthM": round(float(ed.length_m), 2),
                "travelS": round(float(ed.travel_s), 3),
                "highway": ed.highway,
                "name": ed.name,
                "sourceId": ed.source_id,
            }
            for ed in kept_edges
        ]

        # Build up to 2 representative emergency corridor node pairs inside the largest connected subgraph component
        pairs_out: list[dict[str, Any]] = []
        sub_main = largest_comp if len(largest_comp) >= 2 else [nid for nid in self._main_nodes if nid in remap]
        if len(sub_main) >= 2:
            sub_idx = np.asarray(sub_main, dtype=np.int32)
            ne = self._node_e[sub_idx]
            nn = self._node_n[sub_idx]
            w_node = int(sub_main[int(np.argmin(ne))])
            e_node = int(sub_main[int(np.argmax(ne))])
            s_node = int(sub_main[int(np.argmin(nn))])
            n_node = int(sub_main[int(np.argmax(nn))])
            if w_node != e_node:
                pairs_out.append({
                    "id": "east-west",
                    "name": "West-to-East Emergency Corridor",
                    "startNode": remap[w_node],
                    "goalNode": remap[e_node],
                })
            if s_node != n_node:
                pairs_out.append({
                    "id": "south-north",
                    "name": "South-to-North Arterial",
                    "startNode": remap[s_node],
                    "goalNode": remap[n_node],
                })

        return {
            "origin": list(self.env.origin),
            "boundsWgs84": [round(float(v), 6) for v in self.env.bounds_wgs84],
            "nodes": nodes_out,
            "edges": edges_out,
            "pairs": pairs_out,
        }


def get_road_analyzer(env: EnvironmentModel) -> RoadImpactAnalyzer:
    """Lazy-cached per-environment road graph builder."""
    lock = getattr(env, "_cache_lock", None)
    if lock is not None:
        with lock:
            cached = getattr(env, "_road_impact_analyzer", None)
            if cached is None:
                cached = RoadImpactAnalyzer(env)
                setattr(env, "_road_impact_analyzer", cached)
            return cached
    cached = getattr(env, "_road_impact_analyzer", None)
    if cached is None:
        cached = RoadImpactAnalyzer(env)
        setattr(env, "_road_impact_analyzer", cached)
    return cached
