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
}

const BADGE_STYLE: Record<string, string> = {
  OBSERVED: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/40',
  DERIVED: 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/40',
  SYNTHETIC: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40',
  NONE: 'bg-slate-500/10 text-slate-600 dark:text-slate-400 border-slate-400/30',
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
}: WorldContextSelectorProps) {
  const analyst = useAnalystScope()
  const [preview, setPreview] = useState<WorldContextPreviewResponse | null>(null)
  const [snapshots, setSnapshots] = useState<WorldSnapshotItem[]>([])
  const [loading, setLoading] = useState(false)
  const [pinning, setPinning] = useState(false)
  const [error, setError] = useState('')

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
    { id: 'synthetic_baseline', label: 'Synthetic', hint: 'Offline deterministic Saudi corridors & ERA5' },
    { id: 'frozen_snapshot', label: 'Frozen Live', hint: 'Freeze current PUBLIC_EVIDENCE tracks, METAR & hazards' },
    ...(allowLiveLvc
      ? [{ id: 'live_lvc_stream' as WorldContextMode, label: 'Live LVC', hint: 'Stream live OpenSky/AIS/METAR updates into active session' }]
      : []),
    { id: 'historical_time_machine', label: 'Historical', hint: 'Replay archived PostGIS known_at / effective_at window' },
  ]

  return (
    <div className="map-card">
      <div className="map-panel-section-head">
        <h3>{sectionNumber ? `${sectionNumber} ` : ''}Real-World Data Bridge (LVC)</h3>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="ux-button"
            onClick={handleSyncFromMapScope}
            title="Copy active 2D Map temporal scope (Monitoring or Historical known_at) into this simulation"
          >
            Sync Map Scope
          </button>
          <button
            type="button"
            className="ux-button"
            onClick={() => void runPreview(value)}
            disabled={loading}
            title="Refresh real-world data preview"
          >
            <RefreshIcon className="size-3.5" />
          </button>
        </div>
      </div>

      {/* Mode Pills */}
      <div className="grid grid-cols-2 gap-1">
        {modes.map((m) => (
          <button
            key={m.id}
            type="button"
            className="ux-button text-xs"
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
            <div className="grid grid-cols-2 gap-1.5 rounded border border-slate-300/60 p-1.5">
              <label className="block col-span-2">
                <span className="text-[11px]">Temporal Lens</span>
                <select
                  className="atlas-field"
                  value={value.temporalLens}
                  onChange={(e) =>
                    onChange({ ...value, temporalLens: e.target.value as WorldTemporalLens, snapshotId: undefined })
                  }
                >
                  <option value="known_at">known_at (Operator Knowledge Cutoff)</option>
                  <option value="effective_at">effective_at (Retrospective Ground Record)</option>
                  <option value="latest">latest (Latest Revisions in Window)</option>
                </select>
              </label>
              <div className="col-span-2 flex items-center gap-1 pt-0.5">
                <span className="text-[10px] ux-muted">Quick window:</span>
                {([1, 6, 24] as const).map((hrs) => (
                  <button
                    key={hrs}
                    type="button"
                    className="ux-button px-1.5 py-0.5 text-[10px]"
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
              <label className="block">
                <span className="text-[11px]">From (UTC ISO)</span>
                <input
                  type="text"
                  className="atlas-field font-mono text-[10px]"
                  value={value.windowFrom ?? ''}
                  onChange={(e) => onChange({ ...value, windowFrom: e.target.value, snapshotId: undefined })}
                />
              </label>
              <label className="block">
                <span className="text-[11px]">To (UTC ISO)</span>
                <input
                  type="text"
                  className="atlas-field font-mono text-[10px]"
                  value={value.windowTo ?? ''}
                  onChange={(e) => onChange({ ...value, windowTo: e.target.value, snapshotId: undefined })}
                />
              </label>
              {value.temporalLens === 'known_at' && (
                <label className="block col-span-2">
                  <span className="text-[11px]">Knowledge Cutoff As-Of (UTC ISO)</span>
                  <input
                    type="text"
                    className="atlas-field font-mono text-[10px]"
                    value={value.asOf ?? ''}
                    placeholder="Defaults to window To"
                    onChange={(e) => onChange({ ...value, asOf: e.target.value || undefined, snapshotId: undefined })}
                  />
                </label>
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
                value={value.snapshotId ?? ''}
                onChange={(e) => onChange({ ...value, snapshotId: e.target.value || undefined })}
              >
                <option value="">Live / Fresh Assembly</option>
                {snapshots.map((s) => (
                  <option key={s.id} value={s.id}>
                    📌 {s.title} ({s.contentSha256.slice(0, 8)})
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              className="ux-button"
              onClick={() => void handlePinSnapshot()}
              disabled={pinning || loading}
              title="Freeze & persist this exact PUBLIC_EVIDENCE slice for reproducible A/B experiments"
            >
              {pinning ? 'Pinning…' : 'Pin Snapshot'}
            </button>
          </div>

          {/* Epistemic Provenance Preview Strip */}
          {loading && <p className="ux-muted text-[11px]">Querying PUBLIC_EVIDENCE archives…</p>}
          {error && <p className="text-[11px] text-rose-500">{error}</p>}
          {preview && !loading && (
            <div className="space-y-1 rounded border border-slate-300/60 p-1.5">
              <div className="flex flex-wrap gap-1">
                {preview.provenance.badges.map((b) => (
                  <span
                    key={b.layer}
                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${BADGE_STYLE[b.badge] ?? BADGE_STYLE.NONE}`}
                  >
                    <span>{b.label.split(' ')[0]}:</span>
                    <strong>{b.badge}</strong>
                    {b.layer === 'traffic' && <span>({b.observed ?? 0} obs)</span>}
                    {b.layer === 'weather' && b.stations && b.stations.length > 0 && (
                      <span>({b.stations.slice(0, 2).join(',')})</span>
                    )}
                    {b.layer === 'hazards' && (b.count ?? 0) > 0 && <span>({b.count})</span>}
                  </span>
                ))}
              </div>
              <div className="text-[10px] font-mono ux-muted">
                SHA {preview.provenance.contextSha256.slice(0, 12)}
                {preview.provenance.surfaceWindMps != null ? ` · Wind ${preview.provenance.surfaceWindMps} m/s` : ''}
                {preview.provenance.visibilityKm != null ? ` · Vis ${preview.provenance.visibilityKm} km` : ''}
                {preview.provenance.smokePlumeCount > 0 ? ` · ${preview.provenance.smokePlumeCount} smoke` : ''}
                {!preview.gatewayConnected ? ' · standalone fallback' : ''}
              </div>
              {value.enableTraffic && preview.provenance.trafficObservedCount === 0 && (
                <div className="text-[10px] text-sky-700 dark:text-sky-300">
                  No observed ADS-B/AIS tracks inside this area right now
                  {value.blendSyntheticFallback ? ' (using deterministic corridor fallback)' : ''}. Try{' '}
                  <strong>Historical</strong> (Last 6h/24h) or a wider 24–30 km theater (
                  <code className="font-mono">riyadh-metro-24km-v1</code>,{' '}
                  <code className="font-mono">jeddah-coast-v1</code>,{' '}
                  <code className="font-mono">jubail-coast-30km-v1</code>).
                </div>
              )}
              {preview.provenance.omissions && preview.provenance.omissions.length > 0 && (
                <div className="text-[10px] text-amber-600 dark:text-amber-400">
                  {preview.provenance.omissions[0].reason}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
