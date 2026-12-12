import { useEffect, useState } from 'react'
import type { Resource } from '@/lib/workspaceContext'
import {
  askGoogleCopilot,
  computeCompositeIndex,
  computeGoogleRoutes,
  createResearchThread,
  getGoogleContextStatus,
  getResearchThread,
  listCompositeIndices,
  listExternalLinks,
  listResearchThreads,
  resolveGooglePlaces,
  searchAlongGoogleRoute,
  type CleanRoomHint,
  type CompositeIndex,
  type ComputeRoutesResponse,
  type CopilotAskResponse,
  type ExternalLink,
  type GeoBounds,
  type GoogleContextStatus,
  type LatLng,
  type ResearchThread,
  type ResolveResponse,
  type SearchPlacesResponse,
} from './googleContextClient'
import { PlacesUIKitCard } from './PlacesUIKitCard'

type DrawerTab = 'copilot' | 'resolve' | 'routes' | 'score'

export interface GoogleContextDrawerProps {
  resource?: Resource
  studyAreaName?: string
  studyCenter?: LatLng
  studyBounds?: GeoBounds
  selectedFeatureId?: string
  selectedFeatureLabel?: string
  mapsJsApiKey?: string
  /** Invoked with ONLY non-Google study geometry & IDs (zero Google raw text). */
  onOpenCleanRoomAssessment?: (hint: CleanRoomHint) => void
}

const DEFAULT_RIYADH_BOUNDS: GeoBounds = {
  west: 46.732,
  south: 24.684,
  east: 46.792,
  north: 24.744,
}

const DEFAULT_RIYADH_CENTER: LatLng = {
  latitude: 24.714444,
  longitude: 46.761685,
}

export function GoogleContextDrawer({
  resource,
  studyAreaName,
  studyCenter = DEFAULT_RIYADH_CENTER,
  studyBounds = DEFAULT_RIYADH_BOUNDS,
  selectedFeatureId,
  selectedFeatureLabel,
  mapsJsApiKey,
  onOpenCleanRoomAssessment,
}: GoogleContextDrawerProps) {
  const [tab, setTab] = useState<DrawerTab>('copilot')
  const [status, setStatus] = useState<GoogleContextStatus | null>(null)
  const [error, setError] = useState<string>('')
  const [busy, setBusy] = useState(false)

  // Copilot state (per-analyst 2-year thread)
  const [threads, setThreads] = useState<ResearchThread[]>([])
  const [activeThread, setActiveThread] = useState<ResearchThread | null>(null)
  const [prompt, setPrompt] = useState('')
  const [enablePro, setEnablePro] = useState(false)
  const [includeReviews, setIncludeReviews] = useState(false)
  const [trafficAware, setTrafficAware] = useState(false)
  const [latestAsk, setLatestAsk] = useState<CopilotAskResponse | null>(null)

  // $0 Resolver state
  const [resolveInput, setResolveInput] = useState('')
  const [resolveResult, setResolveResult] = useState<ResolveResponse | null>(null)
  const [externalLinks, setExternalLinks] = useState<ExternalLink[]>([])

  // Routes & Corridor state
  const [origin, setOrigin] = useState('Al Malqa, Riyadh')
  const [destination, setDestination] = useState('Olaya, Riyadh')
  const [corridorQuery, setCorridorQuery] = useState('hospitals and fuel stations')
  const [routeResult, setRouteResult] = useState<ComputeRoutesResponse | null>(null)
  const [alongResult, setAlongResult] = useState<SearchPlacesResponse | null>(null)

  // Area Composite Score (Customer Value) state
  const [cellLabel, setCellLabel] = useState(studyAreaName || 'Riyadh Priority AOI')
  const [cellLabelEdited, setCellLabelEdited] = useState(false)
  const [profileVersion, setProfileVersion] = useState('civil_infrastructure')
  const [includeGoogleAgg, setIncludeGoogleAgg] = useState(false)
  const [composites, setComposites] = useState<CompositeIndex[]>([])

  useEffect(() => {
    if (!cellLabelEdited && studyAreaName) {
      setCellLabel(studyAreaName)
    }
  }, [studyAreaName, cellLabelEdited])

  useEffect(() => {
    let cancelled = false
    setError('')
    void getGoogleContextStatus(resource)
      .then((s) => {
        if (!cancelled) setStatus(s)
      })
      .catch((e: Error) => {
        if (!cancelled) setError(e.message)
      })
    void listExternalLinks(
      selectedFeatureId ? 'reference_feature' : undefined,
      selectedFeatureId,
      resource,
    )
      .then((res) => {
        if (!cancelled) setExternalLinks(res.items ?? [])
      })
      .catch(() => {})
    void listCompositeIndices(resource)
      .then((res) => {
        if (!cancelled) setComposites(res.items ?? [])
      })
      .catch(() => {})
    void listResearchThreads(resource)
      .then((res) => {
        if (!cancelled) setThreads(res.items ?? [])
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [resource, selectedFeatureId])

  const refreshStatus = async () => {
    try {
      setStatus(await getGoogleContextStatus(resource))
    } catch {
      // keep prior snapshot
    }
  }

  const handleAsk = async () => {
    if (!prompt.trim()) return
    setBusy(true)
    setError('')
    try {
      let threadId = activeThread?.id
      if (!threadId) {
        const created = await createResearchThread(
          { title: prompt.trim().slice(0, 64) },
          resource,
        )
        threadId = created.id
        setThreads((prev) => [created, ...prev])
      }
      const resp = await askGoogleCopilot(
        threadId,
        {
          prompt: prompt.trim(),
          studyCenter,
          studyBounds,
          enablePro,
          includeReviews,
          trafficAware,
        },
        resource,
      )
      setLatestAsk(resp)
      setPrompt('')
      const full = await getResearchThread(threadId, resource)
      setActiveThread(full)
      await refreshStatus()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Copilot request failed')
    } finally {
      setBusy(false)
    }
  }

  const handleResolve = async (attach: boolean) => {
    const lines = resolveInput
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (lines.length === 0) return
    const urls = lines.filter((l) => /^https?:\/\//i.test(l))
    const names = lines.filter((l) => !/^https?:\/\//i.test(l))
    setBusy(true)
    setError('')
    try {
      const res = await resolveGooglePlaces(
        {
          names: names.length ? names : undefined,
          urls: urls.length ? urls : undefined,
          attachTo:
            attach && selectedFeatureId
              ? { targetKind: 'reference_feature', targetId: selectedFeatureId }
              : undefined,
        },
        resource,
      )
      setResolveResult(res)
      if (res.attached?.length) {
        setExternalLinks((prev) => [...(res.attached ?? []), ...prev])
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Resolve failed')
    } finally {
      setBusy(false)
    }
  }

  const handleComputeRoute = async () => {
    setBusy(true)
    setError('')
    try {
      const res = await computeGoogleRoutes(
        { origin, destination, trafficAware: enablePro && trafficAware },
        resource,
      )
      setRouteResult(res)
      await refreshStatus()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Route computation failed')
    } finally {
      setBusy(false)
    }
  }

  const handleSearchAlongRoute = async () => {
    setBusy(true)
    setError('')
    try {
      const res = await searchAlongGoogleRoute(
        {
          textQuery: corridorQuery,
          retrievalToken: routeResult?.retrievalToken,
          origin,
          destination,
          trafficAware,
          includeExtendedDetails: includeReviews,
        },
        resource,
      )
      setAlongResult(res)
      await refreshStatus()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Corridor search failed')
    } finally {
      setBusy(false)
    }
  }

  const handleComputeComposite = async () => {
    setBusy(true)
    setError('')
    try {
      const idx = await computeCompositeIndex(
        {
          cellId: `aoi-${studyBounds.west.toFixed(3)}-${studyBounds.south.toFixed(3)}`,
          areaLabel: cellLabel || 'Selected Study Area',
          bounds: studyBounds,
          profileVersion,
          includeGoogleAggregate: Boolean(status?.enabled && status?.proEnabled && includeGoogleAgg),
        },
        resource,
      )
      setComposites((prev) => [idx, ...prev])
      await refreshStatus()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Composite index computation failed')
    } finally {
      setBusy(false)
    }
  }

  const enabled = Boolean(status?.enabled)
  const proEnabled = Boolean(status?.proEnabled)

  return (
    <div className="space-y-3 text-xs" data-testid="google-context-drawer">
      {/* Sidecar status & budget banner */}
      <div className="rounded border border-[var(--emad-border-subtle)] bg-[var(--emad-surface-inset)] p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold">Hybrid Place Intelligence</span>
          <span
            className="rounded px-1.5 py-0.5 text-[11px]"
            data-testid="google-sidecar-badge"
          >
            {enabled ? 'Live Google Sidecar ON' : 'Open GIS Only (Sidecar OFF)'}
          </span>
        </div>
        <div className="mt-1 text-[11px] text-[var(--emad-text-secondary)]" data-testid="active-study-aoi">
          Active AOI: {studyAreaName || 'Riyadh Reference'} ({studyBounds.west.toFixed(3)}, {studyBounds.south.toFixed(3)} → {studyBounds.east.toFixed(3)}, {studyBounds.north.toFixed(3)})
        </div>
        {status?.budgets && status.budgets.length > 0 && (
          <div className="mt-2 grid grid-cols-3 gap-1.5 text-[11px]" data-testid="sku-budget-meter">
            {status.budgets
              .filter((b) => b.sku !== 'RESOLUTION_FREE')
              .map((b) => (
                <div
                  key={b.sku}
                  className="rounded border border-[var(--emad-border-subtle)] px-1.5 py-1"
                >
                  <div className="truncate font-medium">
                    {b.sku === 'MAPS_GROUNDING_ESSENTIALS'
                      ? 'Essentials'
                      : b.sku === 'MAPS_GROUNDING_PRO'
                        ? 'Pro'
                        : 'Aggregate'}
                  </div>
                  <div className="text-[var(--emad-text-secondary)]">
                    {b.monthlySpent}/{b.monthlyCap} mo
                  </div>
                </div>
              ))}
          </div>
        )}
        {status && (
          <div className="mt-1.5 text-[11px] text-[var(--emad-text-secondary)]">
            Est. month spend: ${status.estimatedMonthUsd.toFixed(2)} ({status.estimatedMonthSar.toFixed(2)} SAR) · Weather tool blocked (use METAR)
          </div>
        )}
      </div>

      {/* Mode tabs */}
      <div className="flex gap-1 border-b border-[var(--emad-border-subtle)] pb-1.5" role="tablist">
        {(
          [
            ['copilot', 'Copilot (2y)'],
            ['resolve', 'Resolve ($0)'],
            ['routes', 'Routes'],
            ['score', 'Area Score'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className="rounded px-2 py-1 text-[11px] font-medium"
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {error && (
        <div
          role="alert"
          className="rounded border border-red-500/40 bg-red-950/30 p-2 text-red-200"
        >
          {error}
        </div>
      )}

      {/* TAB 1: Bilingual Copilot (2-Year Per-Analyst Threads) */}
      {tab === 'copilot' && (
        <div className="space-y-2.5">
          {!enabled && (
            <p className="text-[var(--emad-text-secondary)]">
              Live Google Agent Tools are disabled (`C4ISR_GOOGLE_CONTEXT_ENABLED=false`). EMAD Layer-1 open places (Overture, Foursquare OS, OSM) and pure-open Area Scores remain fully operational.
            </p>
          )}
          <textarea
            className="atlas-field w-full"
            rows={3}
            placeholder="Ask in Arabic or English about hospitals, logistics, or facilities near this study area…"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            disabled={!enabled || busy}
          />
          <div className="flex flex-wrap items-center gap-3 text-[11px]">
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={enablePro}
                disabled={!enabled || !proEnabled}
                onChange={(e) => setEnablePro(e.target.checked)}
              />
              <span>Pro Tier ($14/1k after 5k free)</span>
            </label>
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={includeReviews}
                disabled={!enabled || !proEnabled || !enablePro}
                onChange={(e) => setIncludeReviews(e.target.checked)}
              />
              <span>Deep Review Insights</span>
            </label>
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={trafficAware}
                disabled={!enabled || !proEnabled || !enablePro}
                onChange={(e) => setTrafficAware(e.target.checked)}
              />
              <span>Live Traffic</span>
            </label>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="ux-button"
              data-primary="true"
              disabled={!enabled || busy || !prompt.trim()}
              onClick={() => void handleAsk()}
            >
              {busy ? 'Querying…' : 'Ask Copilot'}
            </button>
            {onOpenCleanRoomAssessment && (
              <button
                type="button"
                className="ux-button"
                data-testid="clean-room-assessment-btn"
                onClick={() =>
                  onOpenCleanRoomAssessment(
                    latestAsk?.cleanRoomHint ?? {
                      studyBounds,
                      studyCenter,
                      linkedPlaceIds: externalLinks.map((l) => l.externalPlaceId),
                      reminder:
                        'Author an independent assessment backed by EMAD primary evidence only (Sentinel-2, OSM/Overture, FIRMS/USGS).',
                    },
                  )
                }
              >
                Create Clean-Room Assessment
              </button>
            )}
          </div>
          {latestAsk?.toolWarnings && latestAsk.toolWarnings.length > 0 && (
            <div role="status" className="ux-notice">
              {latestAsk.toolWarnings.join(' · ')}
            </div>
          )}

          {activeThread?.messages && activeThread.messages.length > 0 && (
            <div className="space-y-2 border-t border-[var(--emad-border)] pt-2">
              {activeThread.messages.map((m) => (
                <div
                  key={m.id}
                  className="rounded border border-[var(--emad-border)] p-2"
                >
                  <div className="mb-1 text-[10px] uppercase text-[var(--emad-text-secondary)]">
                    {m.role === 'user' ? 'Analyst Prompt' : 'Grounded Briefing (Private 2y Thread)'}
                  </div>
                  <div className="whitespace-pre-wrap">
                    {m.role === 'user' ? m.promptText : m.groundedOutputText}
                  </div>
                  {m.role === 'assistant' && (
                    <PlacesUIKitCard
                      enabled={enabled}
                      mapsJsApiKey={mapsJsApiKey}
                      contentToken={latestAsk?.assistant.id === m.id ? latestAsk.contentTokens?.[0] : undefined}
                      sourceLinks={m.sourceLinks ?? []}
                    />
                  )}
                </div>
              ))}
            </div>
          )}

          {threads.length > 0 && (
            <div className="border-t border-[var(--emad-border)] pt-2">
              <div className="mb-1 text-[11px] font-medium">Your Saved Threads (≤2 Years, Single-Owner RLS)</div>
              <ul className="space-y-1">
                {threads.slice(0, 5).map((t) => (
                  <li key={t.id}>
                    <button
                      type="button"
                      className="text-left underline text-[var(--emad-link)]"
                      onClick={() => void getResearchThread(t.id, resource).then(setActiveThread)}
                    >
                      {t.title}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: $0 Unlimited Resolver & Permanent Place ID Crosswalk */}
      {tab === 'resolve' && (
        <div className="space-y-2.5">
          <p className="text-[var(--emad-text-secondary)]">
            Paste up to 20 Arabic/English facility names or <code>maps.app.goo.gl</code> URLs (one per line). Resolution is <strong>$0 unlimited</strong>; only canonical <code>place_id</code> pointers are stored permanently.
          </p>
          <textarea
            className="atlas-field w-full"
            rows={4}
            placeholder="مستشفى الملك فهد التخصصي&#10;https://maps.app.goo.gl/..."
            value={resolveInput}
            onChange={(e) => setResolveInput(e.target.value)}
            disabled={!enabled || busy}
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="ux-button"
              data-primary="true"
              disabled={!enabled || busy || !resolveInput.trim()}
              onClick={() => void handleResolve(false)}
            >
              Resolve ($0)
            </button>
            {selectedFeatureId && (
              <button
                type="button"
                className="ux-button"
                disabled={!enabled || busy || !resolveInput.trim()}
                onClick={() => void handleResolve(true)}
              >
                Resolve &amp; Link to {selectedFeatureLabel || selectedFeatureId}
              </button>
            )}
          </div>
          {resolveResult && (
            <ul className="space-y-1 rounded border border-[var(--emad-border)] p-2">
              {resolveResult.resolved.map((r, i) => (
                <li key={`${r.placeId}-${i}`} className="flex justify-between gap-2">
                  <span className="truncate">{r.input}</span>
                  <code className="text-[11px]">{r.placeId}</code>
                </li>
              ))}
            </ul>
          )}
          {externalLinks.length > 0 && (
            <div className="border-t border-[var(--emad-border)] pt-2">
              <div className="mb-1 font-medium">Stored Permanent Place ID Links</div>
              <ul className="space-y-1">
                {externalLinks.slice(0, 10).map((l) => (
                  <li key={l.id} className="flex items-center justify-between gap-2">
                    <code className="text-[11px]">{l.externalPlaceId}</code>
                    <span className="text-[11px] text-[var(--emad-text-secondary)]">{l.targetId}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: Routes & Corridor Search */}
      {tab === 'routes' && (
        <div className="space-y-2">
          <input
            className="atlas-field w-full"
            value={origin}
            onChange={(e) => setOrigin(e.target.value)}
            placeholder="Origin (e.g. Al Malqa, Riyadh)"
            disabled={!enabled || busy}
          />
          <input
            className="atlas-field w-full"
            value={destination}
            onChange={(e) => setDestination(e.target.value)}
            placeholder="Destination (e.g. Olaya, Riyadh)"
            disabled={!enabled || busy}
          />
          <div className="flex gap-2">
            <button
              type="button"
              className="atlas-btn-primary px-3 py-1"
              disabled={!enabled || busy}
              onClick={() => void handleComputeRoute()}
            >
              Compute Route
            </button>
          </div>
          {routeResult && (
            <div className="rounded border border-[var(--emad-border)] p-2">
              <div>
                <strong>{routeResult.summary || 'Route'}</strong>: {routeResult.duration} ({(routeResult.distanceMeters / 1000).toFixed(1)} km)
              </div>
              <PlacesUIKitCard enabled={enabled} sourceLinks={routeResult.sourceLinks} />
            </div>
          )}
          <div className="border-t border-[var(--emad-border)] pt-2 space-y-2">
            <input
              className="atlas-field w-full"
              value={corridorQuery}
              onChange={(e) => setCorridorQuery(e.target.value)}
              placeholder="Search along route (Pro)…"
              disabled={!enabled || !proEnabled || busy}
            />
            <button
              type="button"
              className="atlas-btn px-3 py-1"
              disabled={!enabled || !proEnabled || busy}
              onClick={() => void handleSearchAlongRoute()}
            >
              Search Along Route (Pro)
            </button>
            {alongResult && (
              <div className="rounded border border-[var(--emad-border)] p-2">
                <div>{alongResult.summary}</div>
                <PlacesUIKitCard
                  enabled={enabled}
                  mapsJsApiKey={mapsJsApiKey}
                  contentToken={alongResult.contentToken}
                  sourceLinks={alongResult.sourceLinks}
                />
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: Non-Reversible Area Composite Score (Customer Value) */}
      {tab === 'score' && (
        <div className="space-y-2.5">
          <p className="text-[var(--emad-text-secondary)]">
            Computes EMAD&apos;s permanent, non-reversible <strong>Customer Value</strong> index (0–100) blending owned Layer-1 PostGIS data (&ge;55% weight) with optional quantized Places Aggregate intensity (raw counts purged immediately).
          </p>
          <input
            className="atlas-field w-full"
            value={cellLabel}
            onChange={(e) => {
              setCellLabelEdited(true)
              setCellLabel(e.target.value)
            }}
            placeholder="Area label (e.g. Al Malqa, Riyadh)"
          />
          <select
            className="atlas-field w-full"
            value={profileVersion}
            onChange={(e) => setProfileVersion(e.target.value)}
          >
            <option value="civil_infrastructure">Civil Infrastructure</option>
            <option value="commercial_vitality">Commercial Vitality</option>
            <option value="emergency_access">Emergency Access</option>
          </select>
          <label className="flex items-center gap-1.5 text-[11px]">
            <input
              type="checkbox"
              checked={includeGoogleAgg}
              disabled={!enabled || !proEnabled}
              onChange={(e) => setIncludeGoogleAgg(e.target.checked)}
            />
            <span>Blend Places Aggregate API (Pro · raw count purged immediately)</span>
          </label>
          <button
            type="button"
            className="ux-button"
            data-primary="true"
            disabled={busy}
            onClick={() => void handleComputeComposite()}
          >
            Compute Area Score
          </button>

          {composites.length > 0 && (
            <div className="space-y-2 border-t border-[var(--emad-border)] pt-2">
              {composites.slice(0, 5).map((c) => (
                <div key={c.id} className="rounded border border-[var(--emad-border)] p-2">
                  <div className="flex items-center justify-between">
                    <strong>{c.areaLabel || c.cellId}</strong>
                    <span className="font-mono font-semibold">
                      {c.compositeScore.toFixed(1)} / 100 ({c.activityBand})
                    </span>
                  </div>
                  <div className="mt-1 text-[11px] text-[var(--emad-text-secondary)]">
                    Open features: {c.openMetrics.placeFeatureCount + c.openMetrics.referenceFeatureCount} · Area: {c.openMetrics.areaKm2.toFixed(2)} km² · {c.hybridBlended ? 'Hybrid (raw count purged)' : 'Pure Open GIS'}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
