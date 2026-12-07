import type { Feature, FeatureCollection, Polygon } from 'geojson'

export type ExposureChannel = 'population' | 'built' | 'risk'

export interface ExposureGridData {
  nx: number
  ny: number
  bounds: [number, number, number, number]
  cellAreaM2: number
  flags?: number
  worldPop: Float32Array
  landCover: Uint8Array
  builtRatio: Uint8Array
  debrisRisk: Uint16Array
}

export interface ExposureBreakdown {
  builtPct: number
  openPct: number
  waterPct: number
  cellCount: number
}

export interface IsoExposureResult {
  lng: number
  lat: number
  radiusM: number
  areaKm2: number
  totalValue: number
  reachedTarget: boolean
  ringPolygon: Feature<Polygon>
  breakdown: ExposureBreakdown
  spikesGeoJson: FeatureCollection
}

export function parseExposureGridBin(buffer: ArrayBuffer): ExposureGridData {
  if (buffer.byteLength < 52) throw new Error('Invalid EMADEXP1 header')
  const bytes = new Uint8Array(buffer)
  const magic = String.fromCharCode(...bytes.slice(0, 8))
  if (magic !== 'EMADEXP1') throw new Error(`Invalid EMADEXP1 magic: ${magic}`)
  const dv = new DataView(buffer)
  const nx = dv.getUint16(8, true)
  const ny = dv.getUint16(10, true)
  if (nx < 2 || ny < 2 || nx > 1024 || ny > 1024) {
    throw new Error(`Invalid EMADEXP1 dimensions: ${nx}x${ny}`)
  }
  const bounds: [number, number, number, number] = [
    dv.getFloat64(12, true),
    dv.getFloat64(20, true),
    dv.getFloat64(28, true),
    dv.getFloat64(36, true),
  ]
  if (bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) {
    throw new Error('Invalid EMADEXP1 bounds')
  }
  const cellAreaM2 = dv.getFloat32(44, true)
  if (!Number.isFinite(cellAreaM2) || cellAreaM2 <= 0) {
    throw new Error(`Invalid EMADEXP1 cellAreaM2: ${cellAreaM2}`)
  }
  const flags = dv.getUint32(48, true)
  const nCells = nx * ny
  if (buffer.byteLength !== 52 + nCells * 8) {
    throw new Error(`EMADEXP1 size mismatch: expected ${52 + nCells * 8}, got ${buffer.byteLength}`)
  }
  let off = 52
  const worldPop = new Float32Array(buffer.slice(off, off + nCells * 4))
  off += nCells * 4
  const landCover = new Uint8Array(buffer, off, nCells)
  off += nCells
  const builtRatio = new Uint8Array(buffer, off, nCells)
  off += nCells
  const debrisRisk = new Uint16Array(buffer.slice(off, off + nCells * 2))
  return { nx, ny, bounds, cellAreaM2, flags, worldPop, landCover, builtRatio, debrisRisk }
}

export function synthesizeExposureGrid(
  bounds: [number, number, number, number],
  features: Feature[],
  dim = 48,
): ExposureGridData {
  const [w, s, e, n] = bounds
  const nx = Math.max(2, dim)
  const ny = Math.max(2, dim)
  const nCells = nx * ny
  const worldPop = new Float32Array(nCells)
  const landCover = new Uint8Array(nCells)
  const builtRatio = new Uint8Array(nCells)
  const debrisRisk = new Uint16Array(nCells)

  const latMid = 0.5 * (s + n)
  const cosLat = Math.max(0.2, Math.cos((latMid * Math.PI) / 180))
  const dxM = ((e - w) / nx) * 111319.49 * cosLat
  const dyM = ((n - s) / ny) * 111132.92
  const cellAreaM2 = Math.max(100, dxM * dyM)

  const hotspots: Array<[number, number, number]> = []
  for (const f of features.slice(0, 120)) {
    if (f.geometry.type === 'Point') {
      hotspots.push([f.geometry.coordinates[0], f.geometry.coordinates[1], 1])
    } else if (f.geometry.type === 'Polygon' && f.geometry.coordinates[0]?.[0]) {
      hotspots.push([f.geometry.coordinates[0][0][0], f.geometry.coordinates[0][0][1], 1.5])
    }
  }
  const cx = (w + e) * 0.5
  const cy = (s + n) * 0.5
  if (!hotspots.length) hotspots.push([cx, cy, 1])

  const invSpanX = 1 / Math.max(1e-5, e - w)
  const invSpanY = 1 / Math.max(1e-5, n - s)
  for (let row = 0; row < ny; row++) {
    const lat = n - ((row + 0.5) / ny) * (n - s)
    for (let col = 0; col < nx; col++) {
      const lon = w + ((col + 0.5) / nx) * (e - w)
      const idx = row * nx + col
      let score = 0.15
      for (const [hlon, hlat, wt] of hotspots) {
        const d2 = ((lon - hlon) * invSpanX) ** 2 + ((lat - hlat) * invSpanY) ** 2
        score += wt * Math.exp(-d2 * 18)
      }
      const norm = Math.min(1, score / 2.4)
      worldPop[idx] = 8 + norm * 340
      builtRatio[idx] = Math.round(norm * 235)
      landCover[idx] = norm > 0.38 ? 50 : ((row + col) % 11 === 0 ? 80 : 60)
      debrisRisk[idx] = Math.round(norm * 45000)
    }
  }
  return { nx, ny, bounds, cellAreaM2, worldPop, landCover, builtRatio, debrisRisk }
}

function makeCirclePolygon(lng: number, lat: number, radiusM: number, segments = 48): Feature<Polygon> {
  const cosLat = Math.max(0.2, Math.cos((lat * Math.PI) / 180))
  const dLon = radiusM / (111319.49 * cosLat)
  const dLat = radiusM / 111132.92
  const ring: Array<[number, number]> = []
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2
    ring.push([
      Math.max(-180, Math.min(180, lng + Math.cos(a) * dLon)),
      Math.max(-85, Math.min(85, lat + Math.sin(a) * dLat)),
    ])
  }
  return {
    type: 'Feature',
    id: 'iso-exposure-ring',
    geometry: { type: 'Polygon', coordinates: [ring] },
    properties: { kind: 'analytical-ring' },
  }
}

export function buildExposureSpikesGeoJson(
  grid: ExposureGridData,
  channel: ExposureChannel,
  spikeStride = 4,
): FeatureCollection {
  const { nx, ny, bounds } = grid
  const [w, s, e, n] = bounds
  const stride = Math.max(2, spikeStride)
  const cellDLon = ((e - w) / nx) * stride * 0.35
  const cellDLat = ((n - s) / ny) * stride * 0.35
  const spikeFeatures: Feature[] = []
  for (let row = 0; row < ny; row += stride) {
    for (let col = 0; col < nx; col += stride) {
      let sum = 0
      let cnt = 0
      for (let dr = 0; dr < stride && row + dr < ny; dr++) {
        for (let dc = 0; dc < stride && col + dc < nx; dc++) {
          const idx = (row + dr) * nx + (col + dc)
          sum +=
            channel === 'population'
              ? grid.worldPop[idx]
              : channel === 'built'
                ? (grid.builtRatio[idx] / 255) * 100
                : grid.debrisRisk[idx] / 655.35
          cnt++
        }
      }
      const mean = cnt > 0 ? sum / cnt : 0
      if (mean <= 1) continue
      const clon = w + ((col + stride * 0.5) / nx) * (e - w)
      const clat = n - ((row + stride * 0.5) / ny) * (n - s)
      const h = Math.min(2400, Math.max(20, mean * 4.5))
      spikeFeatures.push({
        type: 'Feature',
        id: `spike-${row}-${col}`,
        geometry: {
          type: 'Polygon',
          coordinates: [[
            [clon - cellDLon, clat - cellDLat],
            [clon + cellDLon, clat - cellDLat],
            [clon + cellDLon, clat + cellDLat],
            [clon - cellDLon, clat + cellDLat],
            [clon - cellDLon, clat - cellDLat],
          ]],
        },
        properties: { kind: 'analytical-spike', heightM: Math.round(h), intensity: Math.round(mean) },
      })
    }
  }
  return { type: 'FeatureCollection', features: spikeFeatures }
}

export function computeIsoExposureProbe(
  grid: ExposureGridData,
  lng: number,
  lat: number,
  targetValue: number,
  channel: ExposureChannel,
  spikeStride = 4,
  cachedSpikes?: FeatureCollection,
): IsoExposureResult {
  const { nx, ny, bounds } = grid
  const [w, s, e, n] = bounds
  const cosLat = Math.max(0.2, Math.cos((lat * Math.PI) / 180))
  const nCells = nx * ny
  const items: Array<{ distM: number; val: number; lc: number }> = new Array(nCells)

  let ptr = 0
  for (let row = 0; row < ny; row++) {
    const clat = n - ((row + 0.5) / ny) * (n - s)
    const dyM = (clat - lat) * 111132.92
    for (let col = 0; col < nx; col++) {
      const clon = w + ((col + 0.5) / nx) * (e - w)
      const dxM = (clon - lng) * 111319.49 * cosLat
      const distM = Math.hypot(dxM, dyM)
      const val =
        channel === 'population'
          ? grid.worldPop[ptr]
          : channel === 'built'
            ? (grid.builtRatio[ptr] / 255) * 100
            : grid.debrisRisk[ptr] / 655.35
      items[ptr] = { distM, val, lc: grid.landCover[ptr] }
      ptr++
    }
  }
  items.sort((a, b) => a.distM - b.distM)

  let accum = 0
  let radiusM = items[0]?.distM ?? 200
  let builtCount = 0
  let waterCount = 0
  let includedCount = 0

  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    accum += it.val
    includedCount++
    if (it.lc === 50) builtCount++
    else if (it.lc === 80) waterCount++
    radiusM = Math.max(150, it.distM)
    if (accum >= targetValue) break
  }

  const totalCount = Math.max(1, includedCount)
  const builtPct = Math.round((builtCount / totalCount) * 100)
  const waterPct = Math.round((waterCount / totalCount) * 100)
  const breakdown: ExposureBreakdown = {
    builtPct,
    waterPct,
    openPct: Math.max(0, 100 - builtPct - waterPct),
    cellCount: includedCount,
  }

  return {
    lng,
    lat,
    radiusM,
    areaKm2: (Math.PI * radiusM * radiusM) / 1_000_000,
    totalValue: accum,
    reachedTarget: accum >= targetValue,
    ringPolygon: makeCirclePolygon(lng, lat, radiusM),
    breakdown,
    spikesGeoJson: cachedSpikes ?? buildExposureSpikesGeoJson(grid, channel, spikeStride),
  }
}

type ExposureWorkerMessage =
  | { kind: 'set-grid'; grid: ExposureGridData }
  | { kind: 'probe'; seq: number; lng: number; lat: number; targetValue: number; channel: ExposureChannel }
  | { seq?: number; grid?: ExposureGridData; lng: number; lat: number; targetValue: number; channel: ExposureChannel }

let cachedGrid: ExposureGridData | null = null
const cachedSpikesByChannel = new Map<ExposureChannel, FeatureCollection>()

const workerScope = globalThis as unknown as {
  document?: unknown
  onmessage: ((event: MessageEvent<ExposureWorkerMessage>) => void) | null
  postMessage?: (message: unknown) => void
}
if (typeof workerScope.document === 'undefined' && typeof workerScope.postMessage === 'function') {
  workerScope.onmessage = (event) => {
    const msg = event.data
    if ('kind' in msg && msg.kind === 'set-grid') {
      cachedGrid = msg.grid
      cachedSpikesByChannel.clear()
      return
    }
    const grid = ('grid' in msg && msg.grid ? msg.grid : cachedGrid)
    if (!grid) return
    if ('grid' in msg && msg.grid && msg.grid !== cachedGrid) {
      cachedGrid = msg.grid
      cachedSpikesByChannel.clear()
    }
    let spikes = cachedSpikesByChannel.get(msg.channel)
    if (!spikes) {
      spikes = buildExposureSpikesGeoJson(grid, msg.channel)
      cachedSpikesByChannel.set(msg.channel, spikes)
    }
    const result = computeIsoExposureProbe(grid, msg.lng, msg.lat, msg.targetValue, msg.channel, 4, spikes)
    workerScope.postMessage?.({ seq: msg.seq ?? 0, result })
  }
}
