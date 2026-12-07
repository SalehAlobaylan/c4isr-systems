export interface DetectionBox {
  x: number
  y: number
  w: number
  h: number
  label: string
  score: number
}

export interface TrackedObject {
  id: number
  box: DetectionBox
  hits: number
  misses: number
}

export interface TrackSummary {
  confirmedCount: number
  activeTracks: TrackedObject[]
}

function boxIou(a: DetectionBox, b: DetectionBox): number {
  const x0 = Math.max(a.x, b.x)
  const y0 = Math.max(a.y, b.y)
  const x1 = Math.min(a.x + a.w, b.x + b.w)
  const y1 = Math.min(a.y + a.h, b.y + b.h)
  const iw = Math.max(0, x1 - x0)
  const ih = Math.max(0, y1 - y0)
  const inter = iw * ih
  if (inter <= 0) return 0
  const union = Math.max(1e-6, a.w * a.h + b.w * b.h - inter)
  return inter / union
}

function boxCentroidDist(a: DetectionBox, b: DetectionBox): number {
  const ax = a.x + a.w * 0.5
  const ay = a.y + a.h * 0.5
  const bx = b.x + b.w * 0.5
  const by = b.y + b.h * 0.5
  return Math.hypot(ax - bx, ay - by)
}

export class MultiFrameTracker {
  private nextId = 1
  private tracks: TrackedObject[] = []
  private readonly iouThreshold: number
  private readonly maxCentroidDist: number
  private readonly maxMisses: number
  private readonly minConfirmedHits: number

  constructor(opts?: {
    iouThreshold?: number
    maxCentroidDist?: number
    maxMisses?: number
    minConfirmedHits?: number
  }) {
    this.iouThreshold = opts?.iouThreshold ?? 0.25
    this.maxCentroidDist = opts?.maxCentroidDist ?? 0.14
    this.maxMisses = opts?.maxMisses ?? 4
    this.minConfirmedHits = opts?.minConfirmedHits ?? 2
  }

  reset(): void {
    this.nextId = 1
    this.tracks = []
  }

  update(detections: readonly DetectionBox[]): TrackSummary {
    const matchedTracks = new Set<number>()
    const matchedDets = new Set<number>()

    // Greedy association prioritizing IoU, falling back to normalized centroid distance
    const candidates: Array<{ ti: number; di: number; score: number }> = []
    for (let ti = 0; ti < this.tracks.length; ti++) {
      const tr = this.tracks[ti]
      for (let di = 0; di < detections.length; di++) {
        const det = detections[di]
        const iou = boxIou(tr.box, det)
        const dist = boxCentroidDist(tr.box, det)
        if (iou >= this.iouThreshold || dist <= this.maxCentroidDist) {
          const score = iou > 0 ? iou + 1 : 1 - dist / Math.max(1e-3, this.maxCentroidDist)
          candidates.push({ ti, di, score })
        }
      }
    }
    candidates.sort((a, b) => b.score - a.score)

    for (const cand of candidates) {
      if (matchedTracks.has(cand.ti) || matchedDets.has(cand.di)) continue
      matchedTracks.add(cand.ti)
      matchedDets.add(cand.di)
      const tr = this.tracks[cand.ti]
      tr.box = detections[cand.di]
      tr.hits += 1
      tr.misses = 0
    }

    const retained: TrackedObject[] = []
    for (let ti = 0; ti < this.tracks.length; ti++) {
      const tr = this.tracks[ti]
      if (!matchedTracks.has(ti)) {
        tr.misses += 1
      }
      if (tr.misses <= this.maxMisses) {
        retained.push(tr)
      }
    }

    for (let di = 0; di < detections.length; di++) {
      if (matchedDets.has(di)) continue
      retained.push({
        id: this.nextId++,
        box: detections[di],
        hits: 1,
        misses: 0,
      })
    }

    this.tracks = retained
    const confirmed = this.tracks.filter((t) => t.hits >= this.minConfirmedHits)
    return {
      confirmedCount: confirmed.length,
      activeTracks: this.tracks.map((t) => ({ ...t })),
    }
  }
}

export function detectLumaHotspots(
  luma: Uint8ClampedArray,
  prevLuma: Uint8ClampedArray | null,
  width: number,
  height: number,
): DetectionBox[] {
  if (!prevLuma || width <= 4 || height <= 4 || luma.length !== prevLuma.length) return []
  const gx = 8
  const gy = 6
  const cw = Math.max(1, Math.floor(width / gx))
  const ch = Math.max(1, Math.floor(height / gy))
  const boxes: DetectionBox[] = []
  for (let row = 0; row < gy; row++) {
    for (let col = 0; col < gx; col++) {
      let diffSum = 0
      let samples = 0
      const y0 = row * ch
      const x0 = col * cw
      for (let y = y0; y < Math.min(height, y0 + ch); y += 2) {
        const rowOff = y * width
        for (let x = x0; x < Math.min(width, x0 + cw); x += 2) {
          diffSum += Math.abs(luma[rowOff + x] - prevLuma[rowOff + x])
          samples++
        }
      }
      const meanDiff = samples > 0 ? diffSum / samples : 0
      if (meanDiff >= 14) {
        boxes.push({
          x: col / gx,
          y: row / gy,
          w: 1 / gx,
          h: 1 / gy,
          label: 'mover',
          score: Math.min(1, meanDiff / 64),
        })
      }
    }
  }
  return boxes
}

const trackersByFeed = new Map<string, MultiFrameTracker>()
const prevFrameByFeed = new Map<string, Uint8ClampedArray>()

type SensorTrackMessage =
  | { kind: 'detections'; feedId: string; detections: DetectionBox[] }
  | { kind: 'frame'; feedId: string; width: number; height: number; luma: Uint8ClampedArray }
  | { kind: 'reset'; feedId?: string }

const workerScope = globalThis as unknown as {
  document?: unknown
  onmessage: ((event: MessageEvent<SensorTrackMessage>) => void) | null
  postMessage?: (message: unknown) => void
}

if (typeof workerScope.document === 'undefined' && typeof workerScope.postMessage === 'function') {
  workerScope.onmessage = (event) => {
    const msg = event.data
    if (msg.kind === 'reset') {
      if (msg.feedId) {
        trackersByFeed.delete(msg.feedId)
        prevFrameByFeed.delete(msg.feedId)
      } else {
        trackersByFeed.clear()
        prevFrameByFeed.clear()
      }
      return
    }
    let tracker = trackersByFeed.get(msg.feedId)
    if (!tracker) {
      tracker = new MultiFrameTracker()
      trackersByFeed.set(msg.feedId, tracker)
    }
    if (msg.kind === 'detections') {
      const summary = tracker.update(msg.detections)
      workerScope.postMessage?.({ feedId: msg.feedId, summary })
      return
    }
    const prev = prevFrameByFeed.get(msg.feedId) ?? null
    const detections = detectLumaHotspots(msg.luma, prev, msg.width, msg.height)
    prevFrameByFeed.set(msg.feedId, msg.luma)
    const summary = tracker.update(detections)
    workerScope.postMessage?.({ feedId: msg.feedId, summary })
  }
}
