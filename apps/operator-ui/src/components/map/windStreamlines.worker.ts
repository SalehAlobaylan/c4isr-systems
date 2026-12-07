export interface WindFieldSlice {
  longitudes: number[]
  latitudes: number[]
  u: Array<number | null>
  v: Array<number | null>
  pressureHPa?: number
  validTime?: string
}

const DEG2RAD = Math.PI / 180

function lonToMercatorX(lon: number): number {
  return (lon + 180) / 360
}

function latToMercatorY(lat: number): number {
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat))
  const rad = clamped * DEG2RAD
  return (1 - Math.asinh(Math.tan(rad)) / Math.PI) * 0.5
}

export function bakeWindStreamlines(slice: WindFieldSlice): Float32Array {
  const { longitudes, latitudes, u, v } = slice
  const w = longitudes.length
  const h = latitudes.length
  if (w < 2 || h < 2 || u.length < w * h || v.length < w * h) {
    return new Float32Array(0)
  }

  const lonMin = Math.min(...longitudes)
  const lonMax = Math.max(...longitudes)
  const latMin = Math.min(...latitudes)
  const latMax = Math.max(...latitudes)
  const lonSpan = lonMax - lonMin
  const latSpan = latMax - latMin
  if (lonSpan <= 1e-6 || latSpan <= 1e-6) return new Float32Array(0)

  const ascendingLon = longitudes[w - 1] > longitudes[0]
  const ascendingLat = latitudes[h - 1] > latitudes[0]

  const sampleUV = (lon: number, lat: number): [number, number] | null => {
    if (lon < lonMin || lon > lonMax || lat < latMin || lat > latMax) return null
    const fx = ascendingLon
      ? ((lon - longitudes[0]) / (longitudes[w - 1] - longitudes[0])) * (w - 1)
      : ((longitudes[0] - lon) / (longitudes[0] - longitudes[w - 1])) * (w - 1)
    const fy = ascendingLat
      ? ((lat - latitudes[0]) / (latitudes[h - 1] - latitudes[0])) * (h - 1)
      : ((latitudes[0] - lat) / (latitudes[0] - latitudes[h - 1])) * (h - 1)

    const x0 = Math.max(0, Math.min(w - 2, Math.floor(fx)))
    const y0 = Math.max(0, Math.min(h - 2, Math.floor(fy)))
    const x1 = x0 + 1
    const y1 = y0 + 1
    const tx = Math.max(0, Math.min(1, fx - x0))
    const ty = Math.max(0, Math.min(1, fy - y0))

    const idx00 = y0 * w + x0
    const idx10 = y0 * w + x1
    const idx01 = y1 * w + x0
    const idx11 = y1 * w + x1
    const valsU = [u[idx00], u[idx10], u[idx01], u[idx11]]
    const valsV = [v[idx00], v[idx10], v[idx01], v[idx11]]
    if (valsU.some((val) => val === null || !Number.isFinite(val)) || valsV.some((val) => val === null || !Number.isFinite(val))) {
      return null
    }
    const su =
      (valsU[0]! * (1 - tx) + valsU[1]! * tx) * (1 - ty) +
      (valsU[2]! * (1 - tx) + valsU[3]! * tx) * ty
    const sv =
      (valsV[0]! * (1 - tx) + valsV[1]! * tx) * (1 - ty) +
      (valsV[2]! * (1 - tx) + valsV[3]! * tx) * ty
    return [su, sv]
  }

  let maxSpeed = 1
  for (let i = 0; i < w * h; i++) {
    const ui = u[i]
    const vi = v[i]
    if (ui !== null && vi !== null && Number.isFinite(ui) && Number.isFinite(vi)) {
      const sp = Math.hypot(ui, vi)
      if (sp > maxSpeed) maxSpeed = sp
    }
  }

  const seedCols = 20
  const seedRows = 16
  const steps = 22
  const degStepScale = Math.min(lonSpan, latSpan) * 0.025
  const ribbonHalfWidth = Math.max(0.000018, ((latToMercatorY(latMin) - latToMercatorY(latMax)) / 180) * 0.45)

  // Output stride: 6 floats per vertex (mx, my, nx, ny, phase, speedNorm), 6 vertices per segment
  const verts: number[] = []

  for (let sy = 0; sy < seedRows; sy++) {
    for (let sx = 0; sx < seedCols; sx++) {
      let lon = lonMin + ((sx + 0.5 + ((sy % 2) * 0.35 - 0.175)) / seedCols) * lonSpan
      let lat = latMin + ((sy + 0.5) / seedRows) * latSpan
      const pathPts: Array<[number, number, number]> = []

      for (let k = 0; k < steps; k++) {
        const k1 = sampleUV(lon, lat)
        if (!k1) break
        const sp1 = Math.hypot(k1[0], k1[1])
        if (sp1 < 0.05) break
        const dl1 = (k1[0] / maxSpeed) * degStepScale
        const dp1 = (k1[1] / maxSpeed) * degStepScale
        const k2 = sampleUV(lon + dl1 * 0.5, lat + dp1 * 0.5)
        if (!k2) break
        const nextLon = lon + (k2[0] / maxSpeed) * degStepScale
        const nextLat = lat + (k2[1] / maxSpeed) * degStepScale
        pathPts.push([lonToMercatorX(lon), latToMercatorY(lat), Math.min(1, sp1 / maxSpeed)])
        lon = nextLon
        lat = nextLat
      }

      if (pathPts.length < 3) continue
      const phaseOffset = ((sx * 7 + sy * 13) % 19) / 19
      for (let i = 0; i < pathPts.length - 1; i++) {
        const [x0, y0, s0] = pathPts[i]
        const [x1, y1, s1] = pathPts[i + 1]
        const dx = x1 - x0
        const dy = y1 - y0
        const segLen = Math.hypot(dx, dy)
        if (segLen < 1e-8) continue
        const px = (-dy / segLen) * ribbonHalfWidth
        const py = (dx / segLen) * ribbonHalfWidth
        const ph0 = phaseOffset + i / Math.max(1, pathPts.length - 1)
        const ph1 = phaseOffset + (i + 1) / Math.max(1, pathPts.length - 1)

        // Two triangles forming one smooth quad segment
        verts.push(
          x0 - px, y0 - py, ph0, s0,
          x0 + px, y0 + py, ph0, s0,
          x1 + px, y1 + py, ph1, s1,
          x0 - px, y0 - py, ph0, s0,
          x1 + px, y1 + py, ph1, s1,
          x1 - px, y1 - py, ph1, s1,
        )
      }
    }
  }

  return new Float32Array(verts)
}

const workerScope = globalThis as unknown as {
  document?: unknown
  onmessage: ((event: MessageEvent<WindFieldSlice>) => void) | null
  postMessage?: (message: unknown, transfer?: Transferable[]) => void
}
if (typeof workerScope.document === 'undefined' && typeof workerScope.postMessage === 'function') {
  workerScope.onmessage = (event: MessageEvent<WindFieldSlice>) => {
    const buffer = bakeWindStreamlines(event.data)
    workerScope.postMessage?.(
      { vertices: buffer, vertexCount: Math.floor(buffer.length / 4) },
      [buffer.buffer],
    )
  }
}
