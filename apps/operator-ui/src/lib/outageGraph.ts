import type { Feature, FeatureCollection } from 'geojson'

export interface OutageNode {
  id: number
  lon: number
  lat: number
  east?: number
  north?: number
  label?: string
}

export interface OutageEdge {
  id: number
  u: number
  v: number
  lengthM: number
  travelS: number
  highway: string
  name: string
  sourceId?: string
}

export interface OutagePair {
  id: string
  name: string
  startNode: number
  goalNode: number
}

export interface OutageGraph {
  nodes: OutageNode[]
  edges: OutageEdge[]
  pairs: OutagePair[]
}

export interface PairDelta {
  id: string
  name: string
  baselineS: number | null
  outageS: number | null
  severed: boolean
}

export interface OutageEvaluation {
  totalBaselineS: number
  totalOutageS: number
  detourDeltaS: number
  c2LatencyDeltaMs: number
  affectedPairs: number
  severedCount: number
  pairDeltas: PairDelta[]
  rerouteEdgeIds: Set<number>
  severedEdgeIds: Set<number>
}

export interface PathResult {
  totalSeconds: number | null
  edgeIds: number[]
  nodeIds: number[]
}

class MinHeap<T> {
  private items: Array<{ key: number; val: T }> = []

  get size() {
    return this.items.length
  }

  push(key: number, val: T) {
    this.items.push({ key, val })
    let i = this.items.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.items[p].key <= this.items[i].key) break
      ;[this.items[p], this.items[i]] = [this.items[i], this.items[p]]
      i = p
    }
  }

  pop(): { key: number; val: T } | undefined {
    const top = this.items[0]
    const last = this.items.pop()
    if (this.items.length > 0 && last) {
      this.items[0] = last
      let i = 0
      const n = this.items.length
      while (true) {
        const l = i * 2 + 1
        const r = l + 1
        let small = i
        if (l < n && this.items[l].key < this.items[small].key) small = l
        if (r < n && this.items[r].key < this.items[small].key) small = r
        if (small === i) break
        ;[this.items[i], this.items[small]] = [this.items[small], this.items[i]]
        i = small
      }
    }
    return top
  }
}

export function shortestPathSeconds(
  graph: OutageGraph,
  startId: number,
  goalId: number,
  severedEdgeIds: Set<number>,
  speedScales?: Map<number, number>,
): PathResult {
  if (startId === goalId) return { totalSeconds: 0, edgeIds: [], nodeIds: [startId] }

  const adj = new Map<number, Array<{ to: number; edgeId: number; weight: number }>>()
  for (const ed of graph.edges) {
    if (severedEdgeIds.has(ed.id)) continue
    const scale = speedScales?.get(ed.id) ?? 1
    if (scale <= 0.01) continue
    const w = ed.travelS / scale
    if (!adj.has(ed.u)) adj.set(ed.u, [])
    if (!adj.has(ed.v)) adj.set(ed.v, [])
    adj.get(ed.u)!.push({ to: ed.v, edgeId: ed.id, weight: w })
    adj.get(ed.v)!.push({ to: ed.u, edgeId: ed.id, weight: w })
  }

  const dist = new Map<number, number>([[startId, 0]])
  const prev = new Map<number, { from: number; edgeId: number }>()
  const heap = new MinHeap<number>()
  heap.push(0, startId)

  while (heap.size > 0) {
    const cur = heap.pop()!
    if (cur.val === goalId) {
      const edgeIds: number[] = []
      const nodeIds: number[] = [goalId]
      let cursor = goalId
      while (cursor !== startId) {
        const step = prev.get(cursor)
        if (!step) break
        edgeIds.push(step.edgeId)
        nodeIds.push(step.from)
        cursor = step.from
      }
      edgeIds.reverse()
      nodeIds.reverse()
      return { totalSeconds: cur.key, edgeIds, nodeIds }
    }
    if (cur.key > (dist.get(cur.val) ?? Infinity) + 1e-6) continue
    for (const nb of adj.get(cur.val) ?? []) {
      const nd = cur.key + nb.weight
      if (nd < (dist.get(nb.to) ?? Infinity)) {
        dist.set(nb.to, nd)
        prev.set(nb.to, { from: cur.val, edgeId: nb.edgeId })
        heap.push(nd, nb.to)
      }
    }
  }
  return { totalSeconds: null, edgeIds: [], nodeIds: [] }
}

export function evaluateOutage(graph: OutageGraph, severedEdgeIds: Set<number>): OutageEvaluation {
  let totalBaselineS = 0
  let totalOutageS = 0
  let affectedPairs = 0
  const pairDeltas: PairDelta[] = []
  const rerouteEdgeIds = new Set<number>()
  const emptySet = new Set<number>()

  for (const pair of graph.pairs) {
    const base = shortestPathSeconds(graph, pair.startNode, pair.goalNode, emptySet)
    const now = shortestPathSeconds(graph, pair.startNode, pair.goalNode, severedEdgeIds)
    const bS = base.totalSeconds
    const oS = now.totalSeconds
    const severed = bS !== null && oS === null
    if (bS !== null) totalBaselineS += bS
    if (oS !== null) totalOutageS += oS
    else if (bS !== null) totalOutageS += bS * 2.5
    if (severedEdgeIds.size > 0) {
      const pathChanged =
        severed ||
        (bS !== null && oS !== null && Math.abs(oS - bS) > 0.05) ||
        now.edgeIds.length !== base.edgeIds.length ||
        now.edgeIds.some((eid, idx) => eid !== base.edgeIds[idx])
      if (pathChanged) {
        affectedPairs++
        for (const eid of now.edgeIds) rerouteEdgeIds.add(eid)
      }
    }
    pairDeltas.push({ id: pair.id, name: pair.name, baselineS: bS, outageS: oS, severed })
  }

  const detourDeltaS = Math.max(0, totalOutageS - totalBaselineS)
  // Derive proxy C2 handoff RTT penalty (optical/microwave hop reroute estimate)
  const c2LatencyDeltaMs = Math.round(detourDeltaS * 0.45 + severedEdgeIds.size * 18)

  return {
    totalBaselineS,
    totalOutageS,
    detourDeltaS,
    c2LatencyDeltaMs,
    affectedPairs,
    severedCount: severedEdgeIds.size,
    pairDeltas,
    rerouteEdgeIds,
    severedEdgeIds,
  }
}

export function buildViewportTacticalGraph(bounds: [number, number, number, number]): OutageGraph {
  const [w, s, e, n] = bounds
  const cols = 4
  const rows = 3
  const nodes: OutageNode[] = []
  for (let r = 0; r < rows; r++) {
    const lat = s + ((r + 0.5) / rows) * (n - s)
    for (let c = 0; c < cols; c++) {
      const lon = w + ((c + 0.5) / cols) * (e - w)
      nodes.push({ id: r * cols + c, lon, lat, label: `Relay N${r * cols + c + 1}` })
    }
  }
  const cosLat = Math.max(0.2, Math.cos((((s + n) * 0.5) * Math.PI) / 180))
  const edges: OutageEdge[] = []
  const addEdge = (u: number, v: number, hw: string, name: string, speedMps: number) => {
    const a = nodes[u]
    const b = nodes[v]
    const distM = Math.hypot((b.lon - a.lon) * 111319.49 * cosLat, (b.lat - a.lat) * 111132.92)
    edges.push({
      id: edges.length + 1,
      u,
      v,
      lengthM: Math.round(distM),
      travelS: Math.round((distM / speedMps) * 10) / 10,
      highway: hw,
      name,
    })
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols - 1; c++) {
      addEdge(r * cols + c, r * cols + c + 1, r === 1 ? 'motorway' : 'primary', `Corridor E-${r + 1}.${c + 1}`, r === 1 ? 25 : 16)
    }
  }
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols; c++) {
      addEdge(r * cols + c, (r + 1) * cols + c, 'secondary', `Relay V-${c + 1}.${r + 1}`, 14)
    }
  }
  return {
    nodes,
    edges,
    pairs: [
      { id: 'west-east', name: 'Primary East-West Backbone', startNode: 4, goalNode: 7 },
      { id: 'diag-relief', name: 'North-South Backup Trunk', startNode: 0, goalNode: 11 },
    ],
  }
}

export function outageGraphToFeatureCollection(
  graph: OutageGraph,
  evaluation: OutageEvaluation,
): FeatureCollection {
  const nodeById = new Map<number, OutageNode>()
  for (const node of graph.nodes) nodeById.set(node.id, node)
  const edgeFeatures: Feature[] = []
  for (const ed of graph.edges) {
    const u = nodeById.get(ed.u)
    const v = nodeById.get(ed.v)
    if (!u || !v) continue
    const kind = evaluation.severedEdgeIds.has(ed.id)
      ? 'outage-severed'
      : evaluation.rerouteEdgeIds.has(ed.id)
        ? 'outage-reroute'
        : 'outage-corridor'
    edgeFeatures.push({
      type: 'Feature',
      id: `edge-${ed.id}`,
      geometry: { type: 'LineString', coordinates: [[u.lon, u.lat], [v.lon, v.lat]] },
      properties: {
        edgeId: ed.id,
        kind,
        name: ed.name,
        highway: ed.highway,
        travelS: ed.travelS,
      },
    })
  }

  const nodeFeatures: Feature[] = graph.nodes.map((n) => ({
    type: 'Feature',
    id: `node-${n.id}`,
    geometry: { type: 'Point', coordinates: [n.lon, n.lat] },
    properties: { kind: 'outage-node', label: n.label ?? `N${n.id}` },
  }))

  return { type: 'FeatureCollection', features: [...edgeFeatures, ...nodeFeatures] }
}
