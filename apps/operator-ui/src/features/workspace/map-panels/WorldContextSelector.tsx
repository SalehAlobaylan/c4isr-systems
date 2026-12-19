import { useCallback, useEffect, useState } from 'react'
import { RefreshIcon } from '@/components/icons'
import { useAnalystScope } from '../AnalystScopeProvider'
import {
  createWorldSnapshot,
  listWorldSnapshots,
  previewWorldContext,
  type WorldContextConfig,
  type WorldContextMode,
  type WorldContextPreviewResponse,
  type WorldSnapshotItem,
  type WorldTemporalLens,
} from './worldContextClient'

interface WorldContextSelectorProps {
  environmentId: string
  boundsWgs84?: [number, number, number, number]
  value: WorldContextConfig
  onChange: (next: WorldContextConfig) => void
  onPreviewChange?: (preview: WorldContextPreviewResponse | null) => void
  onNotice?: (message: string) => void
  allowLiveLvc?: boolean
  sectionNumber?: string
  collapsible?: boolean
}

const BADGE_STYLE: Record<string, string> = {
  OBSERVED: 'sim-badge--observed',
  DERIVED: 'sim-badge--derived',
  SYNTHETIC: 'sim-badge--synthetic',
  NONE: 'sim-badge--none',
}

function isValidIsoTimestamp(raw?: string): boolean {
  if (!raw || !raw.trim()) return true
  const t = Date.parse(raw.trim())
  return Number.isFinite(t)
}

function isoToUtcLocalInput(raw?: string): string {
  if (!raw) return ''
  const d = new Date(raw)
  if (Number.isNaN(d.getTime())) return ''
  return d.toISOString().slice(0, 16)
}

function utcLocalInputToIso(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const iso = trimmed.length === 16 ? `${trimmed}:00Z` : trimmed.endsWith('Z') ? trimmed : `${trimmed}Z`
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

export function WorldContextSelector({
  environmentId,
  boundsWgs84,
  value,
  onChange,
  onPreviewChange,
  onNotice,
  allowLiveLvc = false,
  sectionNumber,
  collapsible = false,
}: WorldContextSelectorProps) {
  const analyst = useAnalystScope()
  const [preview, setPreview] = useState<WorldContextPreviewResponse | null>(null)
  const [snapshots, setSnapshots] = useState<WorldSnapshotItem[]>([])
  const [loading, setLoading] = useState(false)
  const [pinning, setPinning] = useState(false)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState(() => !collapsible || value.mode !== 'synthetic_baseline')

  useEffect(() => {
    if (value.mode !== 'synthetic_baseline') setExpanded(true)
  }, [value.mode])

  const isValidIso = (s?: string) => !s || !Number.isNaN(Date.parse(s))

  const runPreview = useCallback(
    async (cfg: WorldContextConfig) => {
      if (!environmentId) return
      if (cfg.mode === 'synthetic_baseline' && !cfg.snapshotId) {
        setPreview(null)
        onPreviewChange?.(null)
        setError('')
        return
      }
      if (
        cfg.mode === 'historical_time_machine' &&
        (!isValidIso(cfg.windowFrom) || !isValidIso(cfg.windowTo) || !isValidIso(cfg.asOf))
      ) {
        return
      }
      setLoading(true)
      setError('')
      try {
        const res = await previewWorldContext(environmentId, cfg, boundsWgs84)
        setPreview(res)
        onPreviewChange?.(res)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'World-context preview failed.')
        setPreview(null)
        onPreviewChange?.(null)
      } finally {
        setLoading(false)
      }
    },
    [environmentId, boundsWgs84, onPreviewChange],
  )

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void runPreview(value)
    }, value.mode === 'historical_time_machine' ? 280 : 60)
    return () => window.clearTimeout(timer)
  }, [
    runPreview,
    value.mode,
    value.temporalLens,
    value.snapshotId,
    value.windowFrom,
    value.windowTo,
    value.asOf,
    value.blendSyntheticFallback,
    value.enableTraffic,
    value.enableWeather,
    value.enableHazards,
  ])

  useEffect(() => {
    if (!environmentId) return
    if (value.snapshotId) {
      onChange({ ...value, snapshotId: undefined })
    }
    void listWorldSnapshots(environmentId)
      .then(setSnapshots)
      .catch(() => setSnapshots([]))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [environmentId])

  const setMode = (mode: WorldContextMode) => {
    const next: WorldContextConfig = {
      ...value,
      mode,
      snapshotId: undefined,
      blendSyntheticFallback: mode === 'historical_time_machine' ? false : true,
    }
    if (mode === 'historical_time_machine' && !next.windowFrom) {
      const now = new Date()
      const from = new Date(now.getTime() - 30 * 60 * 1000)
      next.windowFrom = from.toISOString()
      next.windowTo = now.toISOString()
      next.temporalLens = 'known_at'
      next.asOf = now.toISOString()
    }
    onChange(next)
  }

  const handleSyncFromMapScope = () => {
    const scope = analyst?.snapshot?.temporal ?? analyst?.input?.temporal
    if (!scope) {
      onNotice?.('No active Map Scope found; using recent 30-minute window.')
      setMode('historical_time_machine')
      return
    }
    const nowIso = new Date().toISOString()
    const isHist = scope.mode === 'historical' && scope.interval?.from && scope.interval?.to
    const lens: WorldTemporalLens =
      scope.revisionView === 'known_at' || scope.revisionView === 'effective_at' ? scope.revisionView : 'latest'
    const next: WorldContextConfig = {
      ...value,
      mode: isHist ? 'historical_time_machine' : 'frozen_snapshot',
      temporalLens: isHist ? lens : 'latest',
      snapshotId: undefined,
      windowFrom: isHist ? scope.interval?.from : undefined,
      windowTo: isHist ? scope.interval?.to : undefined,
      asOf: isHist ? (scope.asOf ?? scope.interval?.to ?? nowIso) : undefined,
      blendSyntheticFallback: !isHist,
    }
    onChange(next)
    onNotice?.(
      isHist
        ? `Synced Historical Map Scope (${lens}: ${scope.interval?.from?.slice(0, 16)} → ${scope.interval?.to?.slice(0, 16)})`
        : 'Synced Live Map Scope into Frozen Real-World Snapshot.',
    )
  }

  const handlePinSnapshot = async () => {
    if (!environmentId) return
    setPinning(true)
    setError('')
    try {
      const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
      const title = `${environmentId} · ${value.mode.replace(/_/g, ' ')} @ ${stamp}`
      const snap = await createWorldSnapshot(environmentId, title, value, boundsWgs84)
      setSnapshots((prev) => [snap, ...prev.filter((x) => x.id !== snap.id)])
      onChange({ ...value, snapshotId: snap.id })
      onNotice?.(`Pinned World-Context Snapshot ${snap.id} (${snap.contentSha256.slice(0, 10)})`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to pin snapshot.')
    } finally {
      setPinning(false)
    }
  }

  const modes: { id: WorldContextMode; label: string; hint: string }[] = [
    { id: 'synthetic_baseline', label: 'Synthetic', hint: 'Offline deterministic corridors and wind profile' },
    { id: 'frozen_snapshot', label: 'Frozen Live', hint: 'Freeze current live air/maritime traffic, weather, and hazards' },
    ...(allowLiveLvc
      ? [{ id: 'live_lvc_stream' as WorldContextMode, label: 'Live LVC', hint: 'Stream live OpenSky, AIS, and METAR updates into this session' }]
      : []),
    { id: 'historical_time_machine', label: 'Historical', hint: 'Replay an archived time window from recorded data' },
  ]

  const fromInvalid = value.mode === 'historical_time_machine' && !isValidIsoTimestamp(value.windowFrom)
  const toInvalid = value.mode === 'historical_time_machine' && !isValidIsoTimestamp(value.windowTo)
  const asOfInvalid = value.mode === 'historical_time_machine' && value.temporalLens === 'known_at' && !isValidIsoTimestamp(value.asOf)

  const activeModeLabel = modes.find((m) => m.id === value.mode)?.label ?? 'Synthetic'

  return (
    <div className="map-card">
      <div className="map-panel-section-head">
        <div className="flex items-center gap-1.5 min-w-0">
          <h3>{sectionNumber ? `${sectionNumber} ` : ''}Real-World Data Bridge</h3>
          {collapsible && !expanded && (
            <span className="sim-badge sim-badge--synthetic">{activeModeLabel}</span>
          )}
        </div>
        <div className="sim-inline-actions">
          {expanded && (
            <>
              <button
                type="button"
                className="ux-button sim-action-btn"
                onClick={handleSyncFromMapScope}
                title="Copy the active 2D map time scope into this simulation"
              >
                Sync Scope
              </button>
              <button
                type="button"
                className="ux-button sim-icon-btn"
                onClick={() => void runPreview(value)}
                disabled={loading}
                aria-label="Refresh real-world data preview"
                title="Refresh real-world data preview"
              >
                <RefreshIcon className="size-3.5" />
              </button>
            </>
          )}
          {collapsible && (
            <button
              type="button"
              className="ux-button sim-action-btn"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? 'Hide' : 'Configure'}
            </button>
          )}
        </div>
      </div>

      {!expanded ? (
        <p className="ux-muted text-[11px]">
          Offline deterministic corridors &amp; ERA5 wind profile. Click <strong>Configure</strong> to bridge live OpenSky/AIS, METAR, or historical windows.
        </p>
      ) : (
        <>
      {/* Mode Pills */}
      <div className="grid grid-cols-3 gap-1">
        {modes.map((m) => (
          <button
            key={m.id}
            type="button"
            className="ux-button sim-action-btn"
            aria-pressed={value.mode === m.id}
            data-primary={value.mode === m.id ? 'true' : undefined}
            title={m.hint}
            onClick={() => setMode(m.id)}
          >
            {m.label}
          </button>
        ))}
      </div>

      {/* Layer Coupling Checkboxes */}
      {value.mode !== 'synthetic_baseline' && (
        <div className="space-y-2 pt-1 text-xs">
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            <label className="inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={value.enableTraffic}
                onChange={(e) => onChange({ ...value, enableTraffic: e.target.checked, snapshotId: undefined })}
              />
              <span>OpenSky/AIS</span>
            </label>
            <label className="inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={value.enableWeather}
                onChange={(e) => onChange({ ...value, enableWeather: e.target.checked, snapshotId: undefined })}
              />
              <span>METAR Wind/Vis</span>
            </label>
            <label className="inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={value.enableHazards}
                onChange={(e) => onChange({ ...value, enableHazards: e.target.checked, snapshotId: undefined })}
              />
              <span>FIRMS/Flood Hazards</span>
            </label>
          </div>

          {value.mode === 'historical_time_machine' && (
            <div className="grid grid-cols-2 gap-1.5 rounded border border-edge p-2">
              <label className="block col-span-2">
                <span className="text-[11px]">Replay Perspective</span>
                <select
                  className="atlas-field"
                  value={value.temporalLens}
                  onChange={(e) =>
                    onChange({ ...value, temporalLens: e.target.value as WorldTemporalLens, snapshotId: undefined })
                  }
                >
                  <option value="known_at">Knowledge Cutoff (as known to operator)</option>
                  <option value="effective_at">Ground Record (retrospective truth)</option>
                  <option value="latest">Latest Revisions in Window</option>
                </select>
              </label>
              <div className="col-span-2 flex items-center gap-1 pt-0.5">
                <span className="text-[11px] ux-muted">Quick window:</span>
                {([1, 6, 24] as const).map((hrs) => (
                  <button
                    key={hrs}
                    type="button"
                    className="ux-button sim-action-btn"
                    onClick={() => {
                      const now = new Date()
                      const from = new Date(now.getTime() - hrs * 3600 * 1000)
                      onChange({
                        ...value,
                        windowFrom: from.toISOString(),
                        windowTo: now.toISOString(),
                        asOf: value.temporalLens === 'known_at' ? now.toISOString() : value.asOf,
                        snapshotId: undefined,
                      })
                    }}
                  >
                    Last {hrs}h
                  </button>
                ))}
              </div>
              <label className="block col-span-2">
                <span className="text-[11px]">From (UTC)</span>
                <input
                  type="datetime-local"
                  className="atlas-field font-mono text-[11px]"
                  aria-invalid={fromInvalid || undefined}
                  value={isoToUtcLocalInput(value.windowFrom)}
                  onChange={(e) =>
                    onChange({ ...value, windowFrom: utcLocalInputToIso(e.target.value), snapshotId: undefined })
                  }
                />
              </label>
              <label className="block col-span-2">
                <span className="text-[11px]">To (UTC)</span>
                <input
                  type="datetime-local"
                  className="atlas-field font-mono text-[11px]"
                  aria-invalid={toInvalid || undefined}
                  value={isoToUtcLocalInput(value.windowTo)}
                  onChange={(e) =>
                    onChange({ ...value, windowTo: utcLocalInputToIso(e.target.value), snapshotId: undefined })
                  }
                />
              </label>
              {value.temporalLens === 'known_at' && (
                <label className="block col-span-2">
                  <span className="text-[11px]">Knowledge Cutoff As-Of (UTC)</span>
                  <input
                    type="datetime-local"
                    className="atlas-field font-mono text-[11px]"
                    aria-invalid={asOfInvalid || undefined}
                    value={isoToUtcLocalInput(value.asOf)}
                    onChange={(e) =>
                      onChange({ ...value, asOf: utcLocalInputToIso(e.target.value), snapshotId: undefined })
                    }
                  />
                </label>
              )}
              {(fromInvalid || toInvalid || asOfInvalid) && (
                <p role="alert" className="col-span-2 text-[11px] sim-metric-negative">
                  Select a valid UTC date and time.
                </p>
              )}
            </div>
          )}

          <label className="inline-flex items-center gap-1.5 text-[11px] ux-muted">
            <input
              type="checkbox"
              checked={value.blendSyntheticFallback}
              onChange={(e) =>
                onChange({ ...value, blendSyntheticFallback: e.target.checked, snapshotId: undefined })
              }
            />
            <span>Blend deterministic fallback when live traffic is empty</span>
          </label>

          {/* Pinned Snapshot Controls */}
          <div className="flex items-center gap-1.5">
            {snapshots.length > 0 && (
              <select
                className="atlas-field flex-1 text-[11px]"
                aria-label="Pinned real-world snapshot"
                value={value.snapshotId ?? ''}
                onChange={(e) => onChange({ ...value, snapshotId: e.target.value || undefined })}
              >
                <option value="">Live / Fresh Assembly</option>
                {snapshots.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title} ({s.contentSha256.slice(0, 8)})
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              className="ux-button sim-action-btn"
              onClick={() => void handlePinSnapshot()}
              disabled={pinning || loading}
              title="Freeze this real-world data slice for reproducible A/B experiments"
            >
              {pinning ? 'Pinning…' : 'Pin Snapshot'}
            </button>
          </div>

          {/* Epistemic Provenance Preview Strip */}
          {loading && <p className="ux-muted text-[11px]">Querying public evidence archives…</p>}
          {error && <p className="text-[11px] sim-metric-negative" role="alert">{error}</p>}
          {preview && !loading && (
            <div className="space-y-1 rounded border border-edge p-2">
              <div className="flex flex-wrap gap-1">
                {(preview.provenance?.badges ?? []).map((b) => (
                  <span
                    key={b.layer}
                    className={`sim-badge ${BADGE_STYLE[b.badge] ?? BADGE_STYLE.NONE}`}
                  >
                    <span>{b.label.split(' ')[0]}:</span>&nbsp;
                    <strong>{b.badge}</strong>
                    {b.layer === 'traffic' && <span>&nbsp;({b.observed ?? 0})</span>}
                    {b.layer === 'weather' && b.stations && b.stations.length > 0 && (
                      <span>&nbsp;({b.stations.slice(0, 2).join(',')})</span>
                    )}
                    {b.layer === 'hazards' && (b.count ?? 0) > 0 && <span>&nbsp;({b.count})</span>}
                  </span>
                ))}
              </div>
              <div
                className="text-[11px] font-mono ux-muted"
                title={preview.provenance?.contextSha256 ? `Snapshot digest: ${preview.provenance.contextSha256}` : undefined}
              >
                {preview.provenance?.surfaceWindMps != null ? `Wind ${preview.provenance.surfaceWindMps} m/s` : 'Context synced'}
                {preview.provenance?.visibilityKm != null ? ` · Vis ${preview.provenance.visibilityKm} km` : ''}
                {preview.provenance?.smokePlumeCount ? ` · ${preview.provenance.smokePlumeCount} smoke` : ''}
                {!preview.gatewayConnected ? ' · standalone fallback' : ''}
              </div>
              {value.enableTraffic && preview.provenance?.trafficObservedCount === 0 && (
                <div className="text-[11px] ux-muted">
                  No observed ADS-B/AIS tracks in this area right now
                  {value.blendSyntheticFallback ? ' (using deterministic corridor fallback)' : ''}. Try{' '}
                  <strong>Historical</strong> (Last 6h/24h) or a wider 24–30 km theater (Riyadh Metro, Jeddah Coast, or Jubail Coast).
                </div>
              )}
              {preview.provenance?.omissions && preview.provenance.omissions.length > 0 && (
                <div className="text-[11px] sim-metric-warn">
                  {preview.provenance.omissions[0].reason}
                </div>
              )}
            </div>
          )}
        </div>
      )}
        </>
      )}
    </div>
  )
}
