import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import type { FeatureCollection } from 'geojson'
import { ExternalLinkIcon, RefreshIcon, ShieldAlertIcon, XIcon } from '@/components/icons'
import {
  NumericInput,
  SIM_LEGEND_COLORS,
  SimPanelErrorBoundary,
  SimServiceStatus,
  UNIFIED_SIM_HUB_ADDR,
  consumePendingNetworkImport,
  loadSharedSimEnvironmentId,
  loadSharedWorldContext,
  openSimViewerTab,
  saveSharedSimEnvironmentId,
  saveSharedWorldContext,
} from './SimPanelShared'
import {
  SALVO_PRESETS,
  applySalvoPreset,
  buildSalvoOverlay,
  buildSimViewerHref,
  cancelSalvoRun,
  cloneSalvoDraft,
  fetchSalvoEnvironments,
  fetchSalvoHealth,
  fetchSalvoNetworks,
  fetchSalvoRuns,
  isPointInSalvoBounds,
  startLocalSalvoService,
  startSalvoRun,
  subscribeSalvoRun,
  type SalvoBatteryTier,
  type SalvoEnvironment,
  type SalvoHealth,
  type SalvoNetworkItem,
  type SalvoPlacementTool,
  type SalvoPresetId,
  type SalvoRunJob,
  type SalvoSetupDraft,
} from './salvoClient'
import { WorldContextSelector } from './WorldContextSelector'
import {
  DEFAULT_WORLD_CONTEXT_CONFIG,
  mergeWorldContextOverlay,
  type WorldContextConfig,
  type WorldContextPreviewResponse,
} from './worldContextClient'

interface SalvoSetupPanelProps {
  activeTool: SalvoPlacementTool
  onSelectTool: (tool: SalvoPlacementTool) => void
  onOverlayChange: (overlay: FeatureCollection) => void
  onFitBounds: (bounds: [number, number, number, number]) => void
  onNotice: (message: string) => void
  registerMapClick: (handler: ((point: [number, number]) => void) | null) => void
}

const salvoDraftStorageKey = (envId: string) => `emad:salvo-setup-draft:v1:${envId}`

function generateSalvoJobId(): string {
  const hex =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Array.from({ length: 12 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  return `salvjob_${hex}`
}

function isValidSalvoDraftShape(raw: unknown): raw is SalvoSetupDraft {
  if (!raw || typeof raw !== 'object') return false
  const d = raw as Partial<SalvoSetupDraft>
  return (
    typeof d.environmentId === 'string' &&
    Array.isArray(d.batteries) &&
    Array.isArray(d.assets) &&
    Boolean(d.raid && typeof d.raid.uavs === 'number')
  )
}

function loadSavedSalvoDraft(env: SalvoEnvironment): SalvoSetupDraft {
  try {
    const raw = window.sessionStorage.getItem(salvoDraftStorageKey(env.id))
    if (raw) {
      const parsed = JSON.parse(raw)
      if (isValidSalvoDraftShape(parsed) && parsed.environmentId === env.id) {
        return parsed
      }
    }
  } catch {
    // ignore storage errors
  }
  return cloneSalvoDraft(env.defaults)
}

const TIER_META: Record<SalvoBatteryTier, { label: string; color: string; mag: number }> = {
  tier1_sam: { label: 'Tier-1 SAM (~$1.2M est.)', color: SIM_LEGEND_COLORS.tier1_sam, mag: 6 },
  tier2_shorad: { label: 'Tier-2 SHORAD (~$180k est.)', color: SIM_LEGEND_COLORS.tier2_shorad, mag: 8 },
  tier3_point_defense: { label: 'Tier-3 PD (~$18k est.)', color: SIM_LEGEND_COLORS.tier3_point_defense, mag: 16 },
}

const FALLBACK_TIER_META = { label: 'Defense Battery', color: SIM_LEGEND_COLORS.radar, mag: 6 }

export function SalvoSetupPanel(props: SalvoSetupPanelProps) {
  return (
    <SimPanelErrorBoundary panelName="Salvo Defense">
      <SalvoSetupPanelInner {...props} />
    </SimPanelErrorBoundary>
  )
}

function SalvoSetupPanelInner({
  activeTool,
  onSelectTool,
  onOverlayChange,
  onFitBounds,
  onNotice,
  registerMapClick,
}: SalvoSetupPanelProps) {
  const [health, setHealth] = useState<SalvoHealth | null>(null)
  const [envs, setEnvs] = useState<SalvoEnvironment[]>([])
  const [networks, setNetworks] = useState<SalvoNetworkItem[]>([])
  const [draft, setDraft] = useState<SalvoSetupDraft | null>(null)
  const [runs, setRuns] = useState<SalvoRunJob[]>([])
  const [activeJob, setActiveJob] = useState<SalvoRunJob | null>(null)
  const [autoOpen3D, setAutoOpen3D] = useState(true)
  const [popupBlockedUrl, setPopupBlockedUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [starting, setStarting] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [runsExpanded, setRunsExpanded] = useState(false)
  const [error, setError] = useState('')
  const [worldContext, setWorldContext] = useState<WorldContextConfig>(() =>
    loadSharedWorldContext(DEFAULT_WORLD_CONTEXT_CONFIG),
  )
  const [worldPreview, setWorldPreview] = useState<WorldContextPreviewResponse | null>(null)
  const hasFitted = useRef(false)
  const importInputRef = useRef<HTMLInputElement | null>(null)

  const selectedEnv = useMemo(
    () => envs.find((e) => e.id === draft?.environmentId) ?? envs[0],
    [envs, draft?.environmentId],
  )

  const isJobRunning = Boolean(activeJob && (activeJob.status === 'running' || activeJob.status === 'queued'))

  const totalThreats = useMemo(() => {
    if (!draft) return 0
    return draft.raid.decoys + draft.raid.uavs + draft.raid.cruiseMissiles + draft.raid.ballisticMissiles
  }, [draft])

  const totalRounds = useMemo(() => {
    if (!draft) return 0
    return draft.batteries.reduce((sum, b) => sum + b.magazine, 0)
  }, [draft])

  const refreshService = async (fitOnFirst = false, allowAutoStart = false) => {
    setLoading(true)
    setError('')
    try {
      const [h, envList, runList, netList] = await Promise.all([
        fetchSalvoHealth(),
        fetchSalvoEnvironments(),
        fetchSalvoRuns(),
        fetchSalvoNetworks().catch(() => [] as SalvoNetworkItem[]),
      ])
      setHealth(h)
      setEnvs(envList)
      setRuns(runList)
      setNetworks(netList)
      if (envList.length > 0) {
        const pendingNet = consumePendingNetworkImport()
        const sharedEnvId = pendingNet?.environmentId ?? loadSharedSimEnvironmentId()
        const initialEnv = envList.find((e) => e.id === sharedEnvId) ?? envList[0]
        if (fitOnFirst && !hasFitted.current) {
          hasFitted.current = true
          onFitBounds(initialEnv.boundsWgs84)
        }
        setDraft((prev) => {
          let next = prev && envList.some((e) => e.id === prev.environmentId) ? prev : loadSavedSalvoDraft(initialEnv)
          if (pendingNet) {
            const matched = netList.find((x) => x.layoutId === pendingNet.layoutId)
            if (matched) {
              next = {
                ...next,
                environmentId: initialEnv.id,
                sensorNetworkId: matched.layoutId,
                sensors: matched.sensors,
              }
              onNotice(`Imported ${matched.sensorCount} sensors from "${matched.name}" into Salvo.`)
            }
          }
          return next
        })
      }
      if (runList.length > 0 && !activeJob) setActiveJob(runList[0])
    } catch (e) {
      if (allowAutoStart) {
        setStarting(true)
        const boot = await startLocalSalvoService()
        setStarting(false)
        if (boot.ok) {
          await refreshService(fitOnFirst, false)
          return
        }
        setHealth(null)
        setError(boot.error || 'Could not start Salvo Defense service automatically.')
      } else {
        setHealth(null)
        setError(
          e instanceof Error
            ? e.message
            : `Unified Simulation Hub is offline (expected at ${UNIFIED_SIM_HUB_ADDR}).`,
        )
      }
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refreshService(true, true)
    return () => {
      registerMapClick(null)
      onSelectTool(null)
      onOverlayChange({ type: 'FeatureCollection', features: [] })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!draft) return
    saveSharedSimEnvironmentId(draft.environmentId)
    try {
      window.sessionStorage.setItem(salvoDraftStorageKey(draft.environmentId), JSON.stringify(draft))
    } catch {
      // ignore storage errors
    }
  }, [draft])

  useEffect(() => {
    saveSharedWorldContext(worldContext)
  }, [worldContext])

  useEffect(() => {
    const resOverlay = activeJob?.status === 'completed' ? activeJob.resultOverlay : null
    onOverlayChange(
      mergeWorldContextOverlay(buildSalvoOverlay(selectedEnv, draft ?? undefined, resOverlay), worldPreview),
    )
  }, [selectedEnv, draft, activeJob, worldPreview, onOverlayChange])

  useEffect(() => {
    if (!activeTool || !selectedEnv || !draft) {
      registerMapClick(null)
      return
    }
    registerMapClick(([lng, lat]) => {
      if (!isPointInSalvoBounds(lng, lat, selectedEnv.boundsWgs84)) {
        onNotice('Click inside the dashed amber environment boundary.')
        return
      }
      const rLng = Number(lng.toFixed(6))
      const rLat = Number(lat.toFixed(6))
      setDraft((prev) => {
        if (!prev) return prev
        if (activeTool === 'move-asset') {
          const next = prev.assets.map((a, idx) => (idx === 0 ? { ...a, lon: rLng, lat: rLat } : a))
          onNotice(`Moved defended hub to ${rLat.toFixed(4)}°, ${rLng.toFixed(4)}°`)
          return { ...prev, assets: next }
        }
        const tier: SalvoBatteryTier =
          activeTool === 'add-sam' ? 'tier1_sam' : activeTool === 'add-shorad' ? 'tier2_shorad' : 'tier3_point_defense'
        const meta = TIER_META[tier]
        const idx = prev.batteries.filter((b) => b.tier === tier).length + 1
        onNotice(`Placed ${meta.label} #${idx}`)
        return {
          ...prev,
          batteries: [
            ...prev.batteries,
            {
              id: `${tier.slice(0, 5)}-${Date.now().toString(36).slice(-3)}`,
              tier,
              label: `${meta.label.split(' (')[0]} ${idx}`,
              lon: rLng,
              lat: rLat,
              magazine: meta.mag,
            },
          ],
        }
      })
      if (activeTool === 'move-asset') onSelectTool(null)
    })
    return () => registerMapClick(null)
  }, [activeTool, selectedEnv, draft, registerMapClick, onSelectTool, onNotice])

  useEffect(() => {
    if (!activeJob || (activeJob.status !== 'running' && activeJob.status !== 'queued')) return
    let cancelled = false
    const unsub = subscribeSalvoRun(
      activeJob.jobId,
      (u) => {
        if (cancelled) return
        setActiveJob(u)
        setRuns((prev) => prev.map((x) => (x.jobId === u.jobId ? u : x)))
      },
      () => {
        void fetchSalvoRuns().then((l) => {
          if (!cancelled) setRuns(l)
        })
      },
    )
    return () => {
      cancelled = true
      unsub()
    }
  }, [activeJob?.jobId, activeJob?.status])

  const buildViewerHref = (job: SalvoRunJob) => buildSimViewerHref(job.viewerUrl)

  const handleRun = async () => {
    if (!draft || !health) return
    if (totalThreats <= 0) {
      setError('Add at least one incoming threat to the raid wave before running.')
      return
    }
    setError('')
    setPopupBlockedUrl(null)
    setSubmitting(true)
    onSelectTool(null)
    const jobId = generateSalvoJobId()
    try {
      const job = await startSalvoRun({ ...draft, worldContext }, jobId)
      setActiveJob(job)
      setRuns((prev) => [job, ...prev.filter((x) => x.jobId !== job.jobId)])
      if (autoOpen3D) {
        const targetUrl = buildViewerHref(job)
        if (!openSimViewerTab(targetUrl)) {
          setPopupBlockedUrl(targetUrl)
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to start salvo simulation.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleCancelRun = async () => {
    if (!activeJob || !isJobRunning) return
    setCancelling(true)
    try {
      const updated = await cancelSalvoRun(activeJob.jobId)
      setActiveJob(updated)
      setRuns((prev) => prev.map((r) => (r.jobId === updated.jobId ? updated : r)))
      onNotice(`Cancelled salvo run ${activeJob.jobId.slice(-6)}.`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not cancel running salvo.')
    } finally {
      setCancelling(false)
    }
  }

  const handleExportDraft = () => {
    if (!draft) return
    const blob = new Blob([JSON.stringify(draft, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${draft.environmentId}-salvo-setup.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    onNotice('Exported salvo defense setup JSON.')
  }

  const handleImportDraftFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      const parsed = JSON.parse(await file.text())
      if (!isValidSalvoDraftShape(parsed)) {
        setError('Invalid salvo JSON: missing environment, batteries, assets, or raid composition.')
        return
      }
      const targetEnv = envs.find((e) => e.id === parsed.environmentId)
      if (!targetEnv) {
        setError(`Imported salvo targets unknown environment "${parsed.environmentId}".`)
        return
      }
      onSelectTool(null)
      setError('')
      setDraft(parsed)
      if (parsed.worldContext) {
        setWorldContext({ ...DEFAULT_WORLD_CONTEXT_CONFIG, ...parsed.worldContext })
      }
      onFitBounds(targetEnv.boundsWgs84)
      onNotice(`Imported salvo draft "${parsed.title || file.name}".`)
    } catch {
      setError('Could not parse JSON file. Select a valid exported salvo draft.')
    }
  }

  const envNetworks = useMemo(
    () => networks.filter((n) => !draft || n.environmentId === draft.environmentId),
    [networks, draft],
  )

  return (
    <div className="map-drawer-pane">
      {/* 1. Service, Environment, Presets & Sensor Network */}
      <div className="map-card">
        <SimServiceStatus
          title="1. Salvo Defense & Environment"
          readyLabel={health?.aiPolicyAvailable ? 'Ready · AI Policy ON' : 'Ready'}
          versionLabel={health?.engineVersion?.replace('emad-salvo-py-', 'v')}
          viewerHref={health ? `${health.viewerOrigin}/?mapOrigin=${encodeURIComponent(window.location.origin)}` : undefined}
          showAssetsLink
          loading={loading}
          startingService={starting}
          connected={Boolean(health)}
          error={!health ? error : undefined}
          refreshAriaLabel="Reconnect to salvo simulation hub"
          onRefresh={() => void refreshService(false)}
          onStartService={async () => {
            setStarting(true)
            const b = await startLocalSalvoService()
            setStarting(false)
            if (b.ok) await refreshService(true, false)
            else setError(b.error || 'Start failed')
          }}
          onRetryConnection={() => void refreshService(true, false)}
        />

        {envs.length > 0 && draft && selectedEnv && (
          <>
            <label className="block">
              <span>Prepared geographic environment</span>
              <select
                className="atlas-field"
                value={draft.environmentId}
                onChange={(e) => {
                  const next = envs.find((x) => x.id === e.target.value)
                  if (!next) return
                  onSelectTool(null)
                  setDraft(loadSavedSalvoDraft(next))
                  onFitBounds(next.boundsWgs84)
                }}
              >
                {envs.map((env) => (
                  <option key={env.id} value={env.id}>
                    {env.title}
                  </option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-4 gap-1.5">
              <button
                type="button"
                className="ux-button sim-action-btn justify-center"
                title="Fit map camera to environment bounds"
                onClick={() => onFitBounds(selectedEnv.boundsWgs84)}
              >
                Fit
              </button>
              <button
                type="button"
                className="ux-button sim-action-btn justify-center"
                title="Reset batteries, raid wave, and sensors to defaults"
                onClick={() => {
                  onSelectTool(null)
                  setDraft(cloneSalvoDraft(selectedEnv.defaults))
                  onNotice('Reset salvo batteries and raid wave to environment defaults.')
                }}
              >
                Reset
              </button>
              <button
                type="button"
                className="ux-button sim-action-btn justify-center"
                title="Import a previously exported salvo setup JSON"
                onClick={() => importInputRef.current?.click()}
              >
                Import
              </button>
              <button
                type="button"
                className="ux-button sim-action-btn justify-center"
                title="Download current salvo setup as JSON"
                onClick={handleExportDraft}
              >
                Export
              </button>
              <input
                ref={importInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                aria-label="Import salvo draft JSON"
                onChange={(e) => void handleImportDraftFile(e)}
              />
            </div>

            <div className="pt-2 border-t border-edge space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium">Tactical Raid Presets</span>
                <span className="text-[11px] ux-muted">Keeps batteries &amp; sensors</span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {SALVO_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="ux-button text-center leading-tight"
                    data-primary={draft.presetId === p.id || undefined}
                    aria-pressed={draft.presetId === p.id}
                    title={p.summary}
                    onClick={() => {
                      setDraft(applySalvoPreset(selectedEnv, p.id as SalvoPresetId, draft))
                      onNotice(`Loaded Salvo preset: ${p.label} (kept batteries & sensors)`)
                    }}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            {envNetworks.length > 0 && (
              <label className="block pt-2 border-t border-edge">
                <span>Import Sensor Network (from Coverage)</span>
                <select
                  className="atlas-field"
                  value={draft.sensorNetworkId ?? ''}
                  onChange={(e) => {
                    const id = e.target.value || null
                    const net = envNetworks.find((x) => x.layoutId === id)
                    setDraft({
                      ...draft,
                      sensorNetworkId: id,
                      sensors: net ? net.sensors : selectedEnv.defaults.sensors,
                    })
                    if (net) onNotice(`Imported ${net.sensorCount} sensors from "${net.name}"`)
                  }}
                >
                  <option value="">— Default Radar + EO/IR —</option>
                  {envNetworks.map((n) => (
                    <option key={n.layoutId} value={n.layoutId}>
                      {n.name} ({n.sensorCount} sensors)
                    </option>
                  ))}
                </select>
              </label>
            )}
          </>
        )}
      </div>

      {draft && selectedEnv && (
        <WorldContextSelector
          sectionNumber="2."
          environmentId={draft.environmentId}
          boundsWgs84={selectedEnv.boundsWgs84}
          value={worldContext}
          onChange={setWorldContext}
          onPreviewChange={setWorldPreview}
          onNotice={onNotice}
          allowLiveLvc
          collapsible
        />
      )}

      {draft && selectedEnv && (
        <>
          {/* 3. Layered Defense Batteries */}
          <div className="map-card">
            <div className="map-panel-section-head">
              <h3>3. Layered Batteries ({draft.batteries.length})</h3>
              {activeTool && (
                <button type="button" className="ux-button sim-action-btn" onClick={() => onSelectTool(null)}>
                  Done placing
                </button>
              )}
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  ['add-sam', '+ Tier-1 SAM', SIM_LEGEND_COLORS.tier1_sam],
                  ['add-shorad', '+ Tier-2 SHORAD', SIM_LEGEND_COLORS.tier2_shorad],
                  ['add-pd', '+ Tier-3 PD', SIM_LEGEND_COLORS.tier3_point_defense],
                  ['move-asset', 'Move Hub', SIM_LEGEND_COLORS.protected],
                ] as const
              ).map(([tid, label, color]) => (
                <button
                  key={tid}
                  type="button"
                  className="ux-button sim-place-btn"
                  aria-pressed={activeTool === tid}
                  data-primary={activeTool === tid || undefined}
                  onClick={() => onSelectTool(activeTool === tid ? null : tid)}
                >
                  <i className="sim-place-dot" style={{ background: color }} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              ))}
            </div>
            <div className="space-y-1 pt-1">
              {draft.batteries.map((b) => {
                const tierMeta = TIER_META[b.tier] ?? FALLBACK_TIER_META
                return (
                  <div key={b.id} className="sim-wp-row text-xs">
                    <span className="inline-flex items-center gap-1.5 truncate font-medium">
                      <span className="size-2.5 rounded-full shrink-0" style={{ background: tierMeta.color }} />
                      {b.label}
                    </span>
                    <div className="flex items-center gap-1 shrink-0">
                      <NumericInput
                        className="atlas-field w-14 py-0.5 text-right font-mono"
                        min={1}
                        max={40}
                        integer
                        value={b.magazine}
                        aria-label={`${b.label} magazine rounds`}
                        title="Magazine rounds"
                        onCommit={(v) =>
                          setDraft({
                            ...draft,
                            batteries: draft.batteries.map((x) => (x.id === b.id ? { ...x, magazine: v } : x)),
                          })
                        }
                      />
                      <span className="text-[10px] ux-muted">rds</span>
                      <button
                        type="button"
                        className="sim-wp-remove"
                        aria-label={`Remove ${b.label}`}
                        title={`Remove ${b.label}`}
                        disabled={draft.batteries.length <= 1}
                        onClick={() => setDraft({ ...draft, batteries: draft.batteries.filter((x) => x.id !== b.id) })}
                      >
                        <XIcon className="size-3" />
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          {/* 4. Raid Wave Composition */}
          <div className="map-card">
            <div className="map-panel-section-head">
              <h3>4. Mixed Threat Raid ({totalThreats} total)</h3>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span>RF Decoys</span>
                <NumericInput
                  min={0}
                  max={12}
                  integer
                  value={draft.raid.decoys}
                  onCommit={(v) => setDraft({ ...draft, raid: { ...draft.raid, decoys: v } })}
                />
              </label>
              <label className="block">
                <span>One-Way UAVs</span>
                <NumericInput
                  min={0}
                  max={16}
                  integer
                  value={draft.raid.uavs}
                  onCommit={(v) => setDraft({ ...draft, raid: { ...draft.raid, uavs: v } })}
                />
              </label>
              <label className="block">
                <span>Cruise Missiles</span>
                <NumericInput
                  min={0}
                  max={10}
                  integer
                  value={draft.raid.cruiseMissiles}
                  onCommit={(v) => setDraft({ ...draft, raid: { ...draft.raid, cruiseMissiles: v } })}
                />
              </label>
              <label className="block">
                <span>Ballistic Missiles</span>
                <NumericInput
                  min={0}
                  max={6}
                  integer
                  value={draft.raid.ballisticMissiles}
                  onCommit={(v) => setDraft({ ...draft, raid: { ...draft.raid, ballisticMissiles: v } })}
                />
              </label>
              <label className="block">
                <span>EO/IR Vis (km)</span>
                <NumericInput
                  min={0.5}
                  max={30}
                  value={draft.visibilityKm}
                  onCommit={(v) => setDraft({ ...draft, visibilityKm: v })}
                />
              </label>
              <label className="block">
                <span>Seed</span>
                <div className="flex items-center gap-1">
                  <NumericInput
                    min={1}
                    integer
                    value={draft.seed}
                    onCommit={(v) => setDraft({ ...draft, seed: v })}
                  />
                  <button
                    type="button"
                    className="ux-button sim-icon-btn"
                    aria-label="Randomize salvo seed"
                    title="Randomize seed"
                    onClick={() => setDraft({ ...draft, seed: Math.floor(Math.random() * 90000000) + 10000000 })}
                  >
                    <RefreshIcon className="size-3.5" />
                  </button>
                </div>
              </label>
            </div>
            <label className="flex items-center gap-2 text-xs pt-1">
              <input
                type="checkbox"
                checked={draft.enableCivilianTraffic}
                onChange={(e) => setDraft({ ...draft, enableCivilianTraffic: e.target.checked })}
              />
              <span>Airspace deconfliction (1.5 km civil airliner buffer)</span>
            </label>
          </div>

          {/* Latest Salvo Run Summary */}
          {activeJob && (
            <div className="map-card space-y-2 text-xs">
              <div className="map-panel-section-head">
                <h3>
                  Latest Salvo <code>{activeJob.jobId.slice(-6)}</code>
                </h3>
                {activeJob.status === 'completed' && (
                  <a
                    className="ux-button sim-action-btn"
                    href={buildViewerHref(activeJob)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span>Open 3D</span>
                    <ExternalLinkIcon className="size-3" />
                  </a>
                )}
              </div>
              <p className="ux-muted">
                {activeJob.status === 'completed'
                  ? `Completed in ${activeJob.elapsedS ?? '—'}s`
                  : activeJob.stage}
              </p>
              {activeJob.comparison?.wtaVsGreedy && (
                <div className="sim-metric-card sim-metric-card--positive space-y-0.5">
                  <div>
                    <strong>WTA vs Greedy:</strong> Score{' '}
                    <strong className="sim-metric-positive">
                      {activeJob.comparison.wtaVsGreedy.scoreDelta >= 0 ? '+' : ''}
                      {activeJob.comparison.wtaVsGreedy.scoreDelta}
                    </strong>{' '}
                    · Saved <strong>${activeJob.comparison.wtaVsGreedy.costSavedKUsd.toLocaleString()}k</strong> (
                    {activeJob.comparison.wtaVsGreedy.costSavedPct}%)
                  </div>
                </div>
              )}
              {activeJob.comparison?.policies && (
                <div className="space-y-1 font-mono text-[11px]">
                  {Object.entries(activeJob.comparison.policies).map(([pol, row]) => (
                    <div key={pol} className="sim-wp-row">
                      <span className="font-semibold">{pol.replace('_', ' ')}</span>
                      <span>
                        {row.compositeScore}pt · {row.leakers}L · ${row.totalCostKUsd}k · {row.decoyShotsWasted}dec
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Collapsible Recent Salvo Runs */}
          {runs.length > 0 && (
            <div className="map-card">
              <div className="map-panel-section-head">
                <h3>Recent Salvos ({runs.length})</h3>
                <button
                  type="button"
                  className="ux-button sim-action-btn"
                  aria-expanded={runsExpanded}
                  onClick={() => setRunsExpanded((v) => !v)}
                >
                  {runsExpanded ? 'Hide' : 'Show'}
                </button>
              </div>
              {runsExpanded && (
                <div className="space-y-1.5">
                  {runs.slice(0, 6).map((r) => {
                    const bestRow = r.comparison?.policies
                      ? Object.values(r.comparison.policies).sort((a, b) => b.compositeScore - a.compositeScore)[0]
                      : null
                    return (
                      <div
                        key={r.jobId}
                        className="flex items-center justify-between gap-2 rounded border border-edge px-2 py-1.5 text-xs"
                        style={activeJob?.jobId === r.jobId ? { borderColor: 'var(--emad-link)' } : undefined}
                      >
                        <button
                          type="button"
                          className="text-left flex-1 min-w-0"
                          onClick={() => setActiveJob(r)}
                        >
                          <div className="font-medium truncate">
                            {r.jobId.slice(-6)} · {r.environmentId}
                          </div>
                          <div className="ux-muted text-[10px] font-mono">
                            {r.status === 'completed' && bestRow
                              ? `Best ${bestRow.compositeScore}pt · ${bestRow.leakers}L · $${bestRow.totalCostKUsd}k`
                              : r.stage}
                          </div>
                        </button>
                        {r.status === 'completed' && (
                          <a className="underline shrink-0" href={buildViewerHref(r)} target="_blank" rel="noreferrer">
                            3D ↗
                          </a>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* Sticky Execute Bar */}
          <div className="sim-sticky-footer space-y-2">
            <div className="flex items-center justify-between gap-2 text-[11px] ux-muted">
              <span
                className={`font-mono truncate ${totalRounds < totalThreats ? 'sim-metric-warn font-semibold' : ''}`}
                title={
                  totalRounds < totalThreats
                    ? 'Magazine rounds are fewer than incoming threats — consider adding a battery or rounds'
                    : `${totalThreats} incoming threats vs ${totalRounds} total interceptor rounds`
                }
              >
                {totalThreats} threats · {totalRounds} rds · {draft.batteries.length} bat
              </span>
              <label className="inline-flex items-center gap-1 cursor-pointer shrink-0" title="Open 3D Salvo Workbench automatically">
                <input
                  type="checkbox"
                  checked={autoOpen3D}
                  onChange={(e) => setAutoOpen3D(e.target.checked)}
                />
                <span>Auto 3D</span>
              </label>
            </div>

            {popupBlockedUrl && (
              <div role="status" className="ux-notice flex items-center justify-between gap-2 text-xs">
                <span>Browser blocked the 3D tab.</span>
                <a
                  className="ux-button sim-action-btn"
                  data-primary="true"
                  href={popupBlockedUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={() => setPopupBlockedUrl(null)}
                >
                  Open 3D Tab ↗
                </a>
              </div>
            )}

            {health && error && (
              <p className="ux-notice text-xs" role="alert">
                {error}
              </p>
            )}

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="ux-button flex-1 justify-center"
                data-primary="true"
                disabled={!health || submitting || totalThreats <= 0}
                onClick={() => void handleRun()}
              >
                <ShieldAlertIcon className="size-4" />
                <span>
                  {submitting
                    ? 'Starting…'
                    : autoOpen3D
                      ? 'Run Salvo & 3D'
                      : 'Run Salvo'}
                </span>
                {autoOpen3D && <ExternalLinkIcon className="size-3.5" />}
              </button>

              {isJobRunning && (
                <button
                  type="button"
                  className="ux-button sim-action-btn"
                  disabled={cancelling}
                  onClick={() => void handleCancelRun()}
                >
                  {cancelling ? 'Cancelling…' : 'Cancel'}
                </button>
              )}

              {activeJob?.status === 'completed' && !isJobRunning && (
                <a
                  className="ux-button sim-action-btn"
                  href={buildViewerHref(activeJob)}
                  target="_blank"
                  rel="noreferrer"
                  title="Re-open latest completed salvo in 3D"
                >
                  <span>3D</span>
                  <ExternalLinkIcon className="size-3" />
                </a>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}
