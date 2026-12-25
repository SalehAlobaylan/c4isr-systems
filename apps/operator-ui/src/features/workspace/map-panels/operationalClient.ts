/**
 * Typed client for EMAD's 5 End-to-End Operational Solutions (`/api/v1/operational/*`).
 * Sends authenticated Bearer token + EMAD Public Context resource headers matching
 * `internal/app/identity.go`.
 */
import type { FeatureCollection } from 'geojson'
import { API_TOKEN } from '@/lib/api'
import type { Resource } from '@/lib/workspaceContext'
import { getEmadApiToken } from './simPlatformGateway'

export type OperationalSolutionKind =
  | 'road_triage'
  | 'maritime_mda'
  | 'oil_slick'
  | 'desert_mobility'
  | 'gnss_ew'

export interface OperationalSolutionRun {
  id: string
  solutionKind: OperationalSolutionKind
  dataOrigin: 'live_postgis' | 'hybrid_postgis_fixture' | 'pinned_qualification_fixture'
  corridor: string
  summary: Record<string, unknown>
  geojson: FeatureCollection
  alertsEmitted: number
  modelSha256?: string
  receiptSha256: string
  createdBy: string
  createdAt: string
  details?: Record<string, unknown>
}

export interface OperationalSummary {
  latestRuns: Partial<Record<OperationalSolutionKind, OperationalSolutionRun>>
  protectionGeofenceCount: number
  activeAlertCount: number
  runnerReady: boolean
}

export interface OperationalAlert {
  id: string
  type?: string
  title: string
  message: string
  severity: string
  state: string
  createdAt: string
  sourceReference?: Record<string, unknown>
}

export interface RoadVerdictRecord {
  id: string
  corridor: string
  segmentId: string
  verdict: 'pending_field_inspection' | 'under_inspection' | 'confirmed_closed' | 'cleared_reopened'
  notes: string
  inspectorId: string
  recordedAt: string
}

export interface AISWatchbox {
  id: string
  sourceId: string
  name: string
  mode: 'keyframe_60s' | 'swath_burst_raw'
  retentionDays: number
  active: boolean
  bounds: [number, number, number, number]
  createdBy: string
  createdAt: string
  coverageState: 'complete' | 'partial' | 'absent'
  coverageWindows?: Array<{
    id: string
    connectedFrom: string
    connectedTo: string
    frameCount: number
    disconnectReason: string
  }>
}

function buildHeaders(resource?: Resource): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const token = getEmadApiToken() || API_TOKEN
  if (token) headers.Authorization = `Bearer ${token}`
  if (resource) {
    headers['X-EMAD-Workspace-ID'] = resource.workspaceId
    headers['X-EMAD-Environment-ID'] = resource.environmentId
    headers['X-EMAD-Partition'] = resource.partition
  }
  return headers
}

async function opFetch<T>(path: string, resource?: Resource, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/v1/operational${path}`, {
    ...init,
    headers: {
      ...buildHeaders(resource),
      ...((init?.headers as Record<string, string> | undefined) ?? {}),
    },
    cache: 'no-store',
  })
  const text = await res.text()
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    // non-JSON
  }
  if (!res.ok) {
    let msg = ''
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as { message?: unknown; error?: unknown }
      if (typeof obj.message === 'string' && obj.message) {
        msg = obj.message
      } else if (typeof obj.error === 'string' && obj.error) {
        msg = obj.error
      } else if (obj.error && typeof obj.error === 'object' && 'message' in obj.error) {
        msg = String((obj.error as { message: unknown }).message)
      }
    }
    throw new Error(msg || `Operational API returned HTTP ${res.status}`)
  }
  return parsed as T
}

export const operationalClient = {
  summary: (resource?: Resource) => opFetch<OperationalSummary>('/summary', resource),
  listRuns: (resource?: Resource, kind?: OperationalSolutionKind, limit = 15) => {
    const qs = new URLSearchParams()
    if (kind) qs.set('kind', kind)
    qs.set('limit', String(limit))
    return opFetch<{ items: OperationalSolutionRun[]; total: number }>(`/runs?${qs.toString()}`, resource)
  },
  seedGeofences: (resource?: Resource) =>
    opFetch<{ items: Array<{ id: string; name: string; type: string; severity: string }>; total: number }>(
      '/geofences/seed',
      resource,
      { method: 'POST', body: '{}' },
    ),
  alerts: (resource?: Resource) =>
    opFetch<{ items: OperationalAlert[]; total: number }>('/alerts', resource),
  acknowledgeAlert: (resource: Resource | undefined, alertId: string) =>
    opFetch<OperationalAlert>(`/alerts/${encodeURIComponent(alertId)}/acknowledge`, resource, {
      method: 'POST',
      body: '{}',
    }),
  resolveAlert: (resource: Resource | undefined, alertId: string) =>
    opFetch<OperationalAlert>(`/alerts/${encodeURIComponent(alertId)}/resolve`, resource, {
      method: 'POST',
      body: '{}',
    }),
  listWatchboxes: (resource?: Resource) =>
    opFetch<{ items: AISWatchbox[]; total: number }>('/watchboxes', resource),
  createWatchbox: (
    resource: Resource | undefined,
    body: {
      name: string
      mode: 'keyframe_60s' | 'swath_burst_raw'
      retentionDays: number
      bounds: [number, number, number, number]
    },
  ) =>
    opFetch<AISWatchbox>('/watchboxes', resource, { method: 'POST', body: JSON.stringify(body) }),
  setWatchboxMode: (
    resource: Resource | undefined,
    watchboxId: string,
    mode: 'keyframe_60s' | 'swath_burst_raw',
  ) =>
    opFetch<AISWatchbox>(`/watchboxes/${encodeURIComponent(watchboxId)}/mode`, resource, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),
  recordCoverageWindow: (
    resource: Resource | undefined,
    watchboxId: string,
    body: {
      mode: 'keyframe_60s' | 'swath_burst_raw'
      connectedFrom?: string
      connectedTo?: string
      frameCount: number
      disconnectReason: string
    },
  ) =>
    opFetch<Record<string, unknown>>(`/watchboxes/${encodeURIComponent(watchboxId)}/coverage`, resource, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  armSwathBurst: (resource: Resource | undefined, watchboxId: string) =>
    opFetch<{ watchboxId: string; mode: string; passes: Array<Record<string, unknown>> }>(
      `/watchboxes/${encodeURIComponent(watchboxId)}/arm-swath`,
      resource,
      { method: 'POST', body: '{}' },
    ),
  runRoadTriage: (resource: Resource | undefined, corridor: string) =>
    opFetch<OperationalSolutionRun>('/road-triage/run', resource, {
      method: 'POST',
      body: JSON.stringify({ corridor }),
    }),
  recordRoadVerdict: (
    resource: Resource | undefined,
    body: {
      corridor: string
      segmentId: string
      verdict: RoadVerdictRecord['verdict']
      notes?: string
    },
  ) =>
    opFetch<RoadVerdictRecord>('/road-triage/verdicts', resource, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  runMaritimeMDA: (
    resource: Resource | undefined,
    body: { corridor: string; watchboxId?: string; simulateAisGap?: boolean },
  ) =>
    opFetch<OperationalSolutionRun>('/maritime-mda/run', resource, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  runOilSlick: (
    resource: Resource | undefined,
    body: {
      corridor: string
      slickLat?: number
      slickLon?: number
      windSpeedMps?: number
      windFromDeg?: number
      currentSpeedMps?: number
      currentToDeg?: number
      faiAlgalScore?: number
    },
  ) =>
    opFetch<OperationalSolutionRun>('/oil-slick/run', resource, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  runDesertMobility: (
    resource: Resource | undefined,
    body: { corridor: string; dustVisibilityKm?: number; wetnessMultiplier?: number },
  ) =>
    opFetch<OperationalSolutionRun>('/desert-mobility/run', resource, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  runGNSSEW: (resource: Resource | undefined, windowMinutes = 15) =>
    opFetch<OperationalSolutionRun>('/gnss-ew/run', resource, {
      method: 'POST',
      body: JSON.stringify({ windowMinutes }),
    }),
  listGNSSCells: (resource?: Resource) =>
    opFetch<{ items: Array<Record<string, unknown>>; total: number }>('/gnss-ew/cells', resource),
  runTipAndCue: (resource: Resource | undefined) =>
    opFetch<{ cues: Array<Record<string, unknown>>; summary: { cueCount: number }; dataOrigin: string }>(
      '/tip-and-cue/run',
      resource,
      { method: 'POST', body: '{}' },
    ),
}
