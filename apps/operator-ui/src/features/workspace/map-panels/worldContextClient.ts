/**
 * World-Context & LVC Bridge Client (emad.world-context.v1).
 *
 * Previews and pins admitted PUBLIC_EVIDENCE snapshots (OpenSky ADS-B aircraft,
 * AIS vessels, NOAA METAR weather, NASA FIRMS smoke plumes, and EONET/USGS/GDACS
 * hazards) via Go's `/api/v1/sim-platform/world-context/*` gateway, falling back
 * cleanly to `/sim-api/api/world-context/*` in zero-Docker local mode.
 */
import type { Feature, FeatureCollection } from 'geojson'
import { getEmadApiToken, isSimGatewayActive } from './simPlatformGateway'

export type WorldContextMode =
  | 'synthetic_baseline'
  | 'frozen_snapshot'
  | 'historical_time_machine'
  | 'live_lvc_stream'

export type WorldTemporalLens = 'latest' | 'known_at' | 'effective_at'

export interface WorldContextConfig {
  mode: WorldContextMode
  temporalLens: WorldTemporalLens
  snapshotId?: string
  windowFrom?: string
  windowTo?: string
  asOf?: string
  blendSyntheticFallback: boolean
  enableTraffic: boolean
  enableWeather: boolean
  enableHazards: boolean
}

export interface WorldProvenanceBadge {
  layer: 'traffic' | 'weather' | 'hazards'
  label: string
  badge: 'OBSERVED' | 'DERIVED' | 'SYNTHETIC' | 'NONE'
  origin: string
  observed?: number
  synthetic?: number
  stations?: string[]
  visibilityKm?: number | null
  windSpeedMps?: number | null
  count?: number
  smokePlumes?: number
  roadHazards?: number
}

export interface WorldOmission {
  family: string
  reason: string
}

export interface WorldProvenanceSummary {
  schema: string
  snapshotId?: string
  mode: WorldContextMode
  temporalLens: WorldTemporalLens
  environmentId: string
  capturedAt: string
  windowFrom?: string | null
  windowTo?: string | null
  asOf?: string | null
  contextSha256: string
  trafficOrigin: string
  trafficObservedCount: number
  trafficSyntheticCount: number
  weatherOrigin: string
  weatherStations?: string[]
  visibilityKm?: number | null
  surfaceWindMps?: number | null
  hazardOrigin: string
  hazardCount: number
  smokePlumeCount: number
  roadHazardCount: number
  omissions?: WorldOmission[]
  badges: WorldProvenanceBadge[]
}

export interface WorldContextPreviewResponse {
  bundle: Record<string, unknown>
  provenance: WorldProvenanceSummary
  overlay: FeatureCollection
  gatewayConnected: boolean
}

export interface WorldSnapshotItem {
  id: string
  environmentId: string
  title: string
  mode: WorldContextMode
  temporalLens: WorldTemporalLens
  contentSha256: string
  summary: WorldProvenanceSummary
  createdAt?: string
}

export const DEFAULT_WORLD_CONTEXT_CONFIG: WorldContextConfig = {
  mode: 'synthetic_baseline',
  temporalLens: 'latest',
  blendSyntheticFallback: true,
  enableTraffic: true,
  enableWeather: true,
  enableHazards: true,
}

async function worldContextFetch<T>(subPath: string, init?: RequestInit): Promise<T> {
  const useGateway = await isSimGatewayActive()
  const url = useGateway
    ? `/api/v1/sim-platform/world-context${subPath}`
    : `/sim-api/api/world-context${subPath}`

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  }
  if (useGateway) {
    const token = getEmadApiToken()
    if (token) headers.Authorization = `Bearer ${token}`
  }

  const res = await fetch(url, { ...init, headers })
  const text = await res.text()
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    // non-JSON
  }
  if (!res.ok) {
    const msg =
      parsed && typeof parsed === 'object' && 'error' in parsed
        ? String((parsed as { error: unknown }).error)
        : `World-Context API returned HTTP ${res.status}`
    throw new Error(msg)
  }
  return parsed as T
}

export function previewWorldContext(
  environmentId: string,
  config: WorldContextConfig,
  boundsWgs84?: [number, number, number, number],
): Promise<WorldContextPreviewResponse> {
  const body: Record<string, unknown> = {
    environmentId,
    mode: config.mode,
    temporalLens: config.temporalLens,
    snapshotId: config.snapshotId || undefined,
    windowFrom: config.windowFrom || undefined,
    windowTo: config.windowTo || undefined,
    asOf: config.asOf || undefined,
    blendSyntheticFallback: config.blendSyntheticFallback,
    enableTraffic: config.enableTraffic,
    enableWeather: config.enableWeather,
    enableHazards: config.enableHazards,
  }
  if (boundsWgs84 && boundsWgs84.length === 4) {
    body.bounds = {
      west: boundsWgs84[0],
      south: boundsWgs84[1],
      east: boundsWgs84[2],
      north: boundsWgs84[3],
    }
  }
  return worldContextFetch<WorldContextPreviewResponse>('/preview', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function listWorldSnapshots(environmentId?: string): Promise<WorldSnapshotItem[]> {
  const q = environmentId ? `?environmentId=${encodeURIComponent(environmentId)}` : ''
  const res = await worldContextFetch<{ snapshots?: WorldSnapshotItem[] }>(`/snapshots${q}`)
  return res.snapshots ?? []
}

export function createWorldSnapshot(
  environmentId: string,
  title: string,
  config: WorldContextConfig,
  boundsWgs84?: [number, number, number, number],
): Promise<WorldSnapshotItem> {
  const body: Record<string, unknown> = {
    environmentId,
    title,
    mode: config.mode,
    temporalLens: config.temporalLens,
    windowFrom: config.windowFrom || undefined,
    windowTo: config.windowTo || undefined,
    asOf: config.asOf || undefined,
    blendSyntheticFallback: config.blendSyntheticFallback,
    enableTraffic: config.enableTraffic,
    enableWeather: config.enableWeather,
    enableHazards: config.enableHazards,
  }
  if (boundsWgs84 && boundsWgs84.length === 4) {
    body.bounds = {
      west: boundsWgs84[0],
      south: boundsWgs84[1],
      east: boundsWgs84[2],
      north: boundsWgs84[3],
    }
  }
  return worldContextFetch<WorldSnapshotItem>('/snapshots', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

/** Merge previewed real-world GeoJSON features (aircraft, vessels, METAR, hazards) onto a panel overlay. */
export function mergeWorldContextOverlay(
  base: FeatureCollection,
  preview: WorldContextPreviewResponse | null,
): FeatureCollection {
  if (!preview?.overlay?.features?.length) return base
  return {
    type: 'FeatureCollection',
    features: [...base.features, ...(preview.overlay.features as Feature[])],
  }
}
