import type { Feature } from 'geojson'

export interface SensorMediaFeed {
  id: string
  label: string
  kind: 'eo-ir' | 'cctv' | 'uas'
  lng: number
  lat: number
  streamUrl: string
  snapshotUrl?: string
  bearingDeg?: number
  fovDeg?: number
}

export const MIN_PREVIEW_ZOOM = 13
export const MAX_VIDEO_TILES = 4

export function isAirgapSafeMediaUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('//')) return false
  if (trimmed.startsWith('blob:')) return true
  if (trimmed.startsWith('data:')) {
    const lower = trimmed.toLowerCase()
    return lower.startsWith('data:image/') || lower.startsWith('data:video/')
  }
  if (typeof window === 'undefined') {
    return trimmed.startsWith('/') && !trimmed.startsWith('//')
  }
  try {
    const parsed = new URL(trimmed, window.location.origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return parsed.origin === window.location.origin
  } catch {
    return false
  }
}

export function selectVisiblePreviewTiles(
  feeds: readonly SensorMediaFeed[],
  bounds: [number, number, number, number],
  zoom: number,
  center: [number, number],
  maxTiles = MAX_VIDEO_TILES,
): SensorMediaFeed[] {
  if (!Number.isFinite(zoom) || zoom < MIN_PREVIEW_ZOOM || maxTiles <= 0) {
    return []
  }
  const [west, south, east, north] = bounds
  const [cx, cy] = center
  const inBounds = feeds.filter(
    (feed) =>
      Number.isFinite(feed.lng) &&
      Number.isFinite(feed.lat) &&
      feed.lng >= west &&
      feed.lng <= east &&
      feed.lat >= south &&
      feed.lat <= north &&
      (isAirgapSafeMediaUrl(feed.streamUrl) || Boolean(feed.snapshotUrl && isAirgapSafeMediaUrl(feed.snapshotUrl))),
  )
  inBounds.sort((a, b) => {
    const da = (a.lng - cx) ** 2 + (a.lat - cy) ** 2
    const db = (b.lng - cx) ** 2 + (b.lat - cy) ** 2
    return da - db
  })
  return inBounds.slice(0, maxTiles)
}

export function extractSensorFeedsFromFeatures(features: readonly Feature[]): SensorMediaFeed[] {
  const out: SensorMediaFeed[] = []
  const seen = new Set<string>()
  for (const f of features) {
    if (f.geometry?.type !== 'Point') continue
    const props = (f.properties ?? {}) as Record<string, unknown>
    const streamRaw =
      typeof props.streamUrl === 'string'
        ? props.streamUrl
        : typeof props.mediaUrl === 'string'
          ? props.mediaUrl
          : typeof props.videoUrl === 'string'
            ? props.videoUrl
            : ''
    const snapshotRaw =
      typeof props.snapshotUrl === 'string'
        ? props.snapshotUrl
        : typeof props.thumbnailUrl === 'string'
          ? props.thumbnailUrl
          : ''
    const safeStream = isAirgapSafeMediaUrl(streamRaw) ? streamRaw.trim() : ''
    const safeSnap = isAirgapSafeMediaUrl(snapshotRaw) ? snapshotRaw.trim() : ''
    if (!safeStream && !safeSnap) continue
    const [lng, lat] = f.geometry.coordinates
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue
    const id = String(props.recordId ?? props.id ?? f.id ?? `${lng.toFixed(5)},${lat.toFixed(5)}`)
    if (seen.has(id)) continue
    seen.add(id)
    const rawKind = String(props.sensorKind ?? props.kind ?? '').toLowerCase()
    const kind: SensorMediaFeed['kind'] =
      rawKind.includes('uas') || rawKind.includes('drone')
        ? 'uas'
        : rawKind.includes('cctv') || rawKind.includes('cam')
          ? 'cctv'
          : 'eo-ir'
    out.push({
      id,
      label: String(props.title ?? props.name ?? `Feed ${id}`),
      kind,
      lng,
      lat,
      streamUrl: safeStream || safeSnap,
      snapshotUrl: safeSnap || undefined,
      bearingDeg:
        props.bearingDeg != null && props.bearingDeg !== '' && Number.isFinite(Number(props.bearingDeg))
          ? Number(props.bearingDeg)
          : undefined,
      fovDeg:
        props.fovDeg != null && props.fovDeg !== '' && Number.isFinite(Number(props.fovDeg))
          ? Number(props.fovDeg)
          : undefined,
    })
  }
  return out
}
