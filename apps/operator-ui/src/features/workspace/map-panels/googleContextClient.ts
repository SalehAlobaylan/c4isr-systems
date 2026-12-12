/**
 * Typed client for EMAD's feature-flagged Google Context Sidecar
 * (`/api/v1/google-context/*`).
 */
import type { Resource } from '@/lib/workspaceContext'
import { getEmadApiToken } from './simPlatformGateway'

export type GoogleSKU =
  | 'MAPS_GROUNDING_ESSENTIALS'
  | 'MAPS_GROUNDING_PRO'
  | 'PLACES_AGGREGATE_PRO'
  | 'RESOLUTION_FREE'

export interface SourceLink {
  title: string
  placeId?: string
  placeUrl: string
  reviewsUrl?: string
}

export interface LatLng {
  latitude: number
  longitude: number
}

export interface GeoBounds {
  west: number
  south: number
  east: number
  north: number
}

export interface BudgetSnapshot {
  sku: GoogleSKU
  periodMonth: string
  periodDay: string
  monthlySpent: number
  monthlyCap: number
  monthlyFreeCap: number
  monthlyRemaining: number
  dailySpent: number
  dailyCap: number
  dailyRemaining: number
  estimatedMonthUsd: number
  estimatedMonthSar: number
}

export interface GoogleContextStatus {
  enabled: boolean
  proEnabled: boolean
  allowWeatherTool: boolean
  compositeMapOverlay: boolean
  maxToolsPerPrompt: number
  copilotProvider: string
  budgets?: BudgetSnapshot[]
  estimatedMonthUsd: number
  estimatedMonthSar: number
}

export interface ExternalLink {
  id: string
  targetKind: 'reference_feature' | 'investigation' | 'area'
  targetId: string
  provider: string
  externalPlaceId: string
  externalReviewId?: string
  resolvedVia: string
  createdBy: string
  createdAt: string
}

export interface ResolvedPlaceID {
  input: string
  placeId: string
  mapsListUrl?: string
  resolvedVia: string
}

export interface ResolveResponse {
  sku: GoogleSKU
  resolved: ResolvedPlaceID[]
  attached?: ExternalLink[]
}

export interface GroundedPlace {
  placeId: string
  name?: string
  placeUrl?: string
  reviewsUrl?: string
}

export interface SearchPlacesResponse {
  sku: GoogleSKU
  summary: string
  places: GroundedPlace[]
  sourceLinks: SourceLink[]
  contentToken?: string
  tokenTtlSec?: number
  attribution: string
}

export interface ComputeRoutesResponse {
  sku: GoogleSKU
  distanceMeters: number
  duration: string
  summary: string
  retrievalToken?: string
  sourceLinks: SourceLink[]
  attribution: string
}

export interface OpenAreaMetrics {
  areaKm2: number
  referenceFeatureCount: number
  placeFeatureCount: number
  publicEventCount: number
  openDensityPerKm2: number
}

export interface CompositeIndex {
  id: string
  cellId: string
  areaLabel: string
  bounds: GeoBounds
  profileVersion: string
  formulaVersion: string
  compositeScore: number
  activityBand: 'low' | 'moderate' | 'high' | 'very_high'
  hybridBlended: boolean
  openMetrics: OpenAreaMetrics
  openInputDigests?: Record<string, string>
  rawCountPurgedAt?: string
  createdBy: string
  computedAt: string
}

export interface ResearchMessage {
  id: string
  threadId: string
  authorPrincipalId: string
  role: 'user' | 'assistant'
  promptText?: string
  groundedOutputText?: string
  sourceLinks: SourceLink[]
  toolCalls?: Array<{ tool: string; sku: GoogleSKU; summary?: string }>
  skuBreakdown?: Record<string, number>
  createdAt: string
  expiresAt: string
}

export interface ResearchThread {
  id: string
  investigationId?: string
  areaId?: string
  authorPrincipalId: string
  title: string
  createdAt: string
  updatedAt: string
  expiresAt: string
  messages?: ResearchMessage[]
}

export interface CleanRoomHint {
  studyBounds?: GeoBounds
  studyCenter?: LatLng
  linkedPlaceIds?: string[]
  reminder: string
}

export interface CopilotAskResponse {
  threadId: string
  userMessage: ResearchMessage
  assistant: ResearchMessage
  contentTokens?: string[]
  tokenTtlSec?: number
  attribution: string
  toolWarnings?: string[]
  cleanRoomHint: CleanRoomHint
}

export class GoogleContextApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'GoogleContextApiError'
    this.status = status
    this.code = code
  }
}

async function gcFetch<T>(
  path: string,
  resource?: Resource,
  init?: RequestInit,
): Promise<T> {
  const token = getEmadApiToken()
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    ...(resource
      ? {
          'X-EMAD-Workspace-ID': resource.workspaceId,
          'X-EMAD-Environment-ID': resource.environmentId,
          'X-EMAD-Partition': resource.partition,
          ...(resource.runId ? { 'X-EMAD-Run-ID': resource.runId } : {}),
        }
      : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  }

  const res = await fetch(`/api/v1/google-context${path}`, {
    ...init,
    cache: 'no-store',
    headers,
  })
  if (res.status === 204) {
    return undefined as T
  }
  const text = await res.text()
  const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  if (!res.ok) {
    throw new GoogleContextApiError(
      res.status,
      String(parsed.code ?? 'google_context_error'),
      String(parsed.message ?? res.statusText),
    )
  }
  return parsed as unknown as T
}

export const getGoogleContextStatus = (resource?: Resource) =>
  gcFetch<GoogleContextStatus>('/status', resource)

export const resolveGooglePlaces = (
  body: {
    names?: string[]
    urls?: string[]
    attachTo?: { targetKind: 'reference_feature' | 'investigation' | 'area'; targetId: string }
  },
  resource?: Resource,
) =>
  gcFetch<ResolveResponse>('/resolve', resource, {
    method: 'POST',
    body: JSON.stringify(body),
  })

export const listExternalLinks = (
  targetKind?: string,
  targetId?: string,
  resource?: Resource,
) => {
  const qs = new URLSearchParams()
  if (targetKind) qs.set('targetKind', targetKind)
  if (targetId) qs.set('targetId', targetId)
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return gcFetch<{ items: ExternalLink[]; total: number }>(`/links${suffix}`, resource)
}

export const computeGoogleRoutes = (
  body: {
    origin: string
    destination: string
    travelMode?: string
    trafficAware?: boolean
    languageCode?: string
  },
  resource?: Resource,
) =>
  gcFetch<ComputeRoutesResponse>('/routes', resource, {
    method: 'POST',
    body: JSON.stringify(body),
  })

export const searchAlongGoogleRoute = (
  body: {
    textQuery: string
    retrievalToken?: string
    origin?: string
    destination?: string
    trafficAware?: boolean
    includeExtendedDetails?: boolean
    languageCode?: string
  },
  resource?: Resource,
) =>
  gcFetch<SearchPlacesResponse>('/search-along-route', resource, {
    method: 'POST',
    body: JSON.stringify(body),
  })

export const computeCompositeIndex = (
  body: {
    cellId: string
    areaLabel: string
    bounds: GeoBounds
    profileVersion?: string
    includedTypes?: string[]
    includeGoogleAggregate?: boolean
  },
  resource?: Resource,
) =>
  gcFetch<CompositeIndex>('/composite-indices', resource, {
    method: 'POST',
    body: JSON.stringify(body),
  })

export const listCompositeIndices = (resource?: Resource) =>
  gcFetch<{ items: CompositeIndex[]; total: number }>('/composite-indices', resource)

export const listResearchThreads = (resource?: Resource) =>
  gcFetch<{ items: ResearchThread[]; total: number }>('/threads', resource)

export const createResearchThread = (
  body: { title: string; investigationId?: string; areaId?: string },
  resource?: Resource,
) =>
  gcFetch<ResearchThread>('/threads', resource, {
    method: 'POST',
    body: JSON.stringify(body),
  })

export const getResearchThread = (threadId: string, resource?: Resource) =>
  gcFetch<ResearchThread>(`/threads/${encodeURIComponent(threadId)}`, resource)

export const askGoogleCopilot = (
  threadId: string,
  body: {
    prompt: string
    languageCode?: string
    studyCenter?: LatLng
    studyBounds?: GeoBounds
    origin?: string
    destination?: string
    enablePro?: boolean
    includeReviews?: boolean
    trafficAware?: boolean
  },
  resource?: Resource,
) =>
  gcFetch<CopilotAskResponse>(`/threads/${encodeURIComponent(threadId)}/messages`, resource, {
    method: 'POST',
    body: JSON.stringify(body),
  })
