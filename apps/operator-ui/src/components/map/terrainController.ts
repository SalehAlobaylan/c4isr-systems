import type { Map as LibreMap } from 'maplibre-gl'

export type MapProjectionMode = 'mercator' | 'globe'

export interface TerrainControllerStatus {
  available: boolean
  enabled: boolean
  active: boolean
  exaggeration: number
  reason?: 'zoom-too-low' | 'user-disabled' | 'no-dem'
}

export function applyMapSky(
  map: LibreMap,
  mode: MapProjectionMode,
  options?: { darkAtmosphere?: boolean },
): void {
  if (!map.getStyle()) return
  try {
    if (mode === 'globe') {
      map.setSky({
        'sky-color': options?.darkAtmosphere ? '#09111c' : '#182b3f',
        'horizon-color': options?.darkAtmosphere ? '#17283b' : '#4a6b88',
        'fog-color': options?.darkAtmosphere ? '#0c1622' : '#263e54',
        'sky-horizon-blend': 0.55,
        'fog-ground-blend': 0.5,
        'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 0.85, 6, 0.6, 8, 0],
      })
    } else {
      map.setSky({
        'atmosphere-blend': 0,
        'fog-ground-blend': 0,
        'sky-horizon-blend': 0,
      })
    }
  } catch {
    // WebGL stubs or older style states may decline runtime sky updates.
  }
}

export function applyMapProjection(
  map: LibreMap,
  mode: MapProjectionMode,
  options?: { darkAtmosphere?: boolean },
): void {
  if (!map.getStyle()) return
  try {
    if (mode === 'globe') {
      map.setProjection({
        type: ['interpolate', ['linear'], ['zoom'], 7, 'vertical-perspective', 9, 'mercator'],
      })
    } else {
      map.setProjection({ type: 'mercator' })
    }
    applyMapSky(map, mode, options)
  } catch {
    // WebGL stubs or older style states may decline runtime projection/sky updates.
  }
}

export function batchTerrainLayers(
  map: LibreMap,
  terrainActive: boolean,
  orderedLayerIds?: string[],
): void {
  if (!map.getStyle()) return
  const order = orderedLayerIds ?? map.getLayersOrder()
  if (order.includes('terrain-hillshade')) {
    map.setLayoutProperty('terrain-hillshade', 'visibility', terrainActive ? 'visible' : 'none')
  }
}

export function createTerrainTileCache(options?: {
  maxConcurrent?: number
  maxBytes?: number
}) {
  const maxConcurrent = Math.max(1, options?.maxConcurrent ?? 2)
  const maxBytes = Math.max(256 * 1024, options?.maxBytes ?? 8 * 1024 * 1024)
  const cache = new Map<string, ArrayBuffer>()
  const inflight = new Map<string, Promise<ArrayBuffer>>()
  const queue: Array<() => void> = []
  let activeCount = 0
  let totalBytes = 0

  function drainQueue() {
    while (activeCount < maxConcurrent && queue.length > 0) {
      const next = queue.shift()
      if (next) next()
    }
  }

  function store(key: string, buf: ArrayBuffer) {
    if (buf.byteLength > maxBytes) return
    const prev = cache.get(key)
    if (prev) {
      totalBytes -= prev.byteLength
      cache.delete(key)
    }
    while (totalBytes + buf.byteLength > maxBytes && cache.size > 0) {
      const oldestKey = cache.keys().next().value
      if (oldestKey === undefined) break
      const evicted = cache.get(oldestKey)
      cache.delete(oldestKey)
      if (evicted) totalBytes -= evicted.byteLength
    }
    cache.set(key, buf)
    totalBytes += buf.byteLength
  }

  function runLimited(fn: () => Promise<ArrayBuffer>): Promise<ArrayBuffer> {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const start = () => {
        activeCount += 1
        fn()
          .then(resolve, reject)
          .finally(() => {
            activeCount = Math.max(0, activeCount - 1)
            drainQueue()
          })
      }
      if (activeCount < maxConcurrent) start()
      else queue.push(start)
    })
  }

  async function get(key: string, loader: () => Promise<ArrayBuffer>): Promise<ArrayBuffer> {
    const cached = cache.get(key)
    if (cached) {
      // Refresh LRU position and return a fresh copy so worker transfer never detaches cache memory.
      cache.delete(key)
      cache.set(key, cached)
      return cached.slice(0)
    }
    const existing = inflight.get(key)
    if (existing) {
      const shared = await existing
      return shared.slice(0)
    }
    const promise = runLimited(async () => {
      const loaded = await loader()
      const copy = loaded.slice(0)
      store(key, copy)
      return copy
    }).finally(() => {
      inflight.delete(key)
    })
    inflight.set(key, promise)
    const result = await promise
    return result.slice(0)
  }

  function clear() {
    cache.clear()
    inflight.clear()
    queue.length = 0
    totalBytes = 0
  }

  return { get, clear }
}

function smoothstep(t: number): number {
  const x = Math.max(0, Math.min(1, t))
  return x * x * (3 - 2 * x)
}

export interface TerrainControllerOptions {
  sourceId: string
  enabled: boolean
  minZoom?: number
  exaggeration?: number
  beforeLayerId?: string
  onStatus?: (status: TerrainControllerStatus) => void
}

export interface TerrainControllerHandle {
  update: (next: { enabled?: boolean; exaggeration?: number }) => void
  dispose: () => void
}

export function attachMapTerrain(
  map: LibreMap,
  options: TerrainControllerOptions,
): TerrainControllerHandle {
  let enabled = options.enabled
  let targetExaggeration = options.exaggeration ?? 1.25
  const enableZoom = Math.max(8, Math.min(options.minZoom ?? 10, 11))
  const disableZoom = enableZoom - 0.5

  let terrainActive = false
  let currentExaggeration = 0
  let settleTimer: ReturnType<typeof setTimeout> | null = null
  let rafId = 0
  let disposed = false

  const prevPixelRatio = typeof map.getPixelRatio === 'function' ? map.getPixelRatio() : undefined
  if (typeof window !== 'undefined' && typeof map.setPixelRatio === 'function') {
    const capped = Math.min(window.devicePixelRatio || 1, 1.5)
    if (typeof map.getPixelRatio === 'function' && map.getPixelRatio() > 1.5) {
      map.setPixelRatio(capped)
    }
  }
  const prevMaxPitch = typeof map.getMaxPitch === 'function' ? map.getMaxPitch() : undefined
  if (typeof map.setMaxPitch === 'function' && (prevMaxPitch ?? 85) > 60) {
    map.setMaxPitch(60)
  }

  function ensureHillshadeLayer() {
    if (!map.getStyle() || !map.getSource(options.sourceId)) return
    if (map.getLayer('terrain-hillshade')) return
    const order = map.getLayersOrder()
    const before =
      options.beforeLayerId && order.includes(options.beforeLayerId)
        ? options.beforeLayerId
        : order.find((id) => id === 'street-water' || id === 'region-land' || id === 'region-fill')
    try {
      map.addLayer(
        {
          id: 'terrain-hillshade',
          type: 'hillshade',
          source: options.sourceId,
          layout: { visibility: 'none' },
          paint: {
            'hillshade-exaggeration': 0.35,
            'hillshade-shadow-color': '#1a2733',
            'hillshade-highlight-color': '#e9f0f5',
            'hillshade-accent-color': '#5c7282',
          },
        },
        before,
      )
    } catch {
      // Ignore if hillshade layer cannot be attached to a transitional style.
    }
  }

  function emitStatus(active: boolean) {
    options.onStatus?.({
      available: true,
      enabled,
      active,
      exaggeration: targetExaggeration,
      reason: !enabled ? 'user-disabled' : active ? undefined : 'zoom-too-low',
    })
  }

  function animateTerrain(active: boolean) {
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    if (!map.getStyle() || !map.getSource(options.sourceId)) return
    const order = map.getLayersOrder()
    batchTerrainLayers(map, active, order)
    const startExag = currentExaggeration
    const endExag = active ? targetExaggeration : 0
    const durationMs = 600
    const startedAt = performance.now()

    if (!active && startExag <= 0.01) {
      currentExaggeration = 0
      if (map.getTerrain()?.source === options.sourceId) {
        map.setTerrain(null)
      }
      emitStatus(false)
      return
    }

    const tick = (now: number) => {
      if (disposed || !map.getStyle() || !map.getSource(options.sourceId)) return
      const progress = Math.min(1, (now - startedAt) / durationMs)
      const k = smoothstep(progress)
      currentExaggeration = startExag + (endExag - startExag) * k
      if (currentExaggeration > 0.01) {
        map.setTerrain({ source: options.sourceId, exaggeration: currentExaggeration })
      } else if (map.getTerrain()?.source === options.sourceId) {
        map.setTerrain(null)
      }
      if (progress < 1) {
        rafId = requestAnimationFrame(tick)
      } else {
        rafId = 0
        currentExaggeration = endExag
        if (!active && map.getTerrain()?.source === options.sourceId) {
          map.setTerrain(null)
        }
        emitStatus(active)
      }
    }

    rafId = requestAnimationFrame(tick)
  }

  function evaluateNow() {
    if (disposed || !map.getStyle()) return
    ensureHillshadeLayer()
    const zoom = map.getZoom()
    let nextActive = terrainActive
    if (!enabled) {
      nextActive = false
    } else if (!terrainActive && zoom >= enableZoom) {
      nextActive = true
    } else if (terrainActive && zoom < disableZoom) {
      nextActive = false
    }
    if (nextActive !== terrainActive) {
      terrainActive = nextActive
      animateTerrain(nextActive)
    } else if (terrainActive && Math.abs(currentExaggeration - targetExaggeration) > 0.005) {
      animateTerrain(true)
    } else {
      emitStatus(terrainActive)
    }
  }

  function scheduleEvaluate() {
    if (settleTimer) clearTimeout(settleTimer)
    settleTimer = setTimeout(() => {
      settleTimer = null
      evaluateNow()
    }, 500)
  }

  function handlePitchEnd() {
    if (disposed || !map.getStyle()) return
    if (terrainActive && map.getPitch() > 60) {
      map.setPitch(60)
    }
  }

  map.on('moveend', scheduleEvaluate)
  map.on('zoomend', scheduleEvaluate)
  map.on('pitchend', handlePitchEnd)
  ensureHillshadeLayer()
  evaluateNow()

  return {
    update(next) {
      if (typeof next.enabled === 'boolean') enabled = next.enabled
      if (typeof next.exaggeration === 'number' && Number.isFinite(next.exaggeration)) {
        targetExaggeration = next.exaggeration
      }
      evaluateNow()
    },
    dispose() {
      disposed = true
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      map.off('moveend', scheduleEvaluate)
      map.off('zoomend', scheduleEvaluate)
      map.off('pitchend', handlePitchEnd)
      try {
        if (prevPixelRatio !== undefined && typeof map.setPixelRatio === 'function') {
          map.setPixelRatio(prevPixelRatio)
        }
        if (prevMaxPitch !== undefined && typeof map.setMaxPitch === 'function') {
          map.setMaxPitch(prevMaxPitch)
        }
        if (map.getStyle()) {
          batchTerrainLayers(map, false)
          if (map.getTerrain()?.source === options.sourceId) {
            map.setTerrain(null)
          }
        }
      } catch {
        // Map may already be destroyed during component unmount.
      }
    },
  }
}
