import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import type { FeatureCollection } from 'geojson'
import { ExternalLinkIcon, RadarIcon, RefreshIcon, XIcon } from '@/components/icons'
import {
  NumericInput,
  SIM_LEGEND_COLORS,
  SimPanelErrorBoundary,
  SimServiceStatus,
  UNIFIED_SIM_HUB_ADDR,
  UNIFIED_SIM_HUB_CMD,
  consumePendingNetworkImport,
  loadSharedSimEnvironmentId,
  loadSharedWorldContext,
  openSimViewerTab,
  saveSharedSimEnvironmentId,
  saveSharedWorldContext,
} from './SimPanelShared'
import {
  SIM_TACTICAL_PRESETS,
  applyTacticalPreset,
  buildSimViewerHref,
  buildSimulationOverlay,
  cancelSimRun,
  computePathMetrics,
  draftFromEnvironment,
  fetchSimEnvironments,
  fetchSimHealth,
  fetchSimNetworks,
  fetchSimReplaySourceDraft,
  fetchSimRuns,
  isPointInEnvBounds,
  startLocalSimService,
  startSimRun,
  subscribeSimRun,
  type SharedSensorNetwork,
  type SimEnvironment,
  type SimHealth,
  type SimPlacementTool,
  type SimRunJob,
  type SimRunMode,
  type SimSetupDraft,
  type SimTacticalPresetId,
} from './simClient'
import { WorldContextSelector } from './WorldContextSelector'
import {
  DEFAULT_WORLD_CONTEXT_CONFIG,
  mergeWorldContextOverlay,
  type WorldContextConfig,
  type WorldContextPreviewResponse,
} from './worldContextClient'

interface SimulationSetupPanelProps {
  activeTool: SimPlacementTool
  onSelectTool: (tool: SimPlacementTool) => void
  onOverlayChange: (overlay: FeatureCollection) => void
  onFitBounds: (bounds: [number, number, number, number]) => void
  onNotice: (message: string) => void
  registerMapClick: (handler: ((point: [number, number]) => void) | null) => void
}

const STORAGE_ENV_KEY = 'emad:sim-setup-env:v1'
const draftStorageKey = (envId: string) => `emad:sim-setup-draft:v1:${envId}`
const worldStorageKey = (envId: string) => `emad:sim-setup-world:v1:${envId}`

function generateJobId(): string {
  const hex =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Array.from({ length: 12 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  return `simjob_${hex}`
}

function isValidDraftShape(raw: unknown): raw is SimSetupDraft {
  if (!raw || typeof raw !== 'object') return false
  const d = raw as Partial<SimSetupDraft>
  return (
    typeof d.environmentId === 'string' &&
    Boolean(d.radar && typeof d.radar.lon === 'number' && typeof d.radar.lat === 'number') &&
    Boolean(d.launcher && typeof d.launcher.lon === 'number' && typeof d.launcher.lat === 'number') &&
    Boolean(d.protectedZone && typeof d.protectedZone.lon === 'number' && typeof d.protectedZone.lat === 'number') &&
    Boolean(d.threat && Array.isArray(d.threat.waypoints)) &&
    Boolean(d.atmosphere && Array.isArray(d.atmosphere.windAddEnuMps))
  )
}

function loadSavedDraft(env: SimEnvironment): SimSetupDraft {
  try {
    const raw = window.sessionStorage.getItem(draftStorageKey(env.id))
    if (raw) {
      const parsed = JSON.parse(raw)
      if (isValidDraftShape(parsed) && parsed.environmentId === env.id) {
        return parsed
      }
    }
  } catch {
    // ignore storage errors
  }
  return draftFromEnvironment(env)
}

function loadSavedWorldContext(envId: string): WorldContextConfig {
  try {
    const raw = window.sessionStorage.getItem(worldStorageKey(envId))
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && typeof parsed.mode === 'string') {
        return { ...DEFAULT_WORLD_CONTEXT_CONFIG, ...parsed }
      }
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_WORLD_CONTEXT_CONFIG
}

export function SimulationSetupPanel(props: SimulationSetupPanelProps) {
  return (
    <SimPanelErrorBoundary panelName="Intercept Simulation">
      <SimulationSetupPanelInner {...props} />
    </SimPanelErrorBoundary>
  )
}

function SimulationSetupPanelInner({
  activeTool,
  onSelectTool,
  onOverlayChange,
  onFitBounds,
  onNotice,
  registerMapClick,
}: SimulationSetupPanelProps) {
  const [health, setHealth] = useState<SimHealth | null>(null)
  const [envs, setEnvs] = useState<SimEnvironment[]>([])
  const [draft, setDraft] = useState<SimSetupDraft | null>(null)
  const [runs, setRuns] = useState<SimRunJob[]>([])
  const [activeJob, setActiveJob] = useState<SimRunJob | null>(null)
  const [showResultOverlay, setShowResultOverlay] = useState(true)
  const [autoOpen3D, setAutoOpen3D] = useState(true)
  const [popupBlockedUrl, setPopupBlockedUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [startingService, setStartingService] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [cloningRunId, setCloningRunId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [defaultWaypointAgl, setDefaultWaypointAgl] = useState(140)
  const [activePreset, setActivePreset] = useState<SimTacticalPresetId>('default_uav')
  const [networks, setNetworks] = useState<SharedSensorNetwork[]>([])
  const [worldContext, setWorldContext] = useState<WorldContextConfig>(DEFAULT_WORLD_CONTEXT_CONFIG)
  const [worldPreview, setWorldPreview] = useState<WorldContextPreviewResponse | null>(null)
  const [runsExpanded, setRunsExpanded] = useState(false)
  const hasFittedInitial = useRef(false)
  const importInputRef = useRef<HTMLInputElement | null>(null)

  const selectedEnv = useMemo(
    () => envs.find((e) => e.id === draft?.environmentId) ?? envs[0],
    [envs, draft?.environmentId],
  )

  const pathMetrics = useMemo(
    () => (draft ? computePathMetrics(draft.threat.waypoints, draft.threat.speedMps) : { distanceKm: 0, durationS: 0 }),
    [draft],
  )

  const activeWindPreset = useMemo(() => {
    if (!draft) return 'custom'
    const { windScale, windAddEnuMps } = draft.atmosphere
    const [we, wn] = windAddEnuMps
    if (Math.abs(windScale - 1.0) < 0.01 && Math.abs(we) < 0.01 && Math.abs(wn) < 0.01) return 'era5'
    if (Math.abs(windScale - 1.0) < 0.01 && Math.abs(we - 14) < 0.01 && Math.abs(wn + 5) < 0.01) return 'shamal'
    if (Math.abs(windScale - 2.5) < 0.01 && Math.abs(we) < 0.01 && Math.abs(wn) < 0.01) return 'strong'
    return 'custom'
  }, [draft])

  const isJobRunning = Boolean(activeJob && (activeJob.status === 'running' || activeJob.status === 'queued'))

  const refreshService = async (fitOnFirstLoad = false, allowAutoStart = false) => {
    setLoading(true)
    setError('')
    try {
      const [h, envList, runList, netList] = await Promise.all([
        fetchSimHealth(),
        fetchSimEnvironments(),
        fetchSimRuns(),
        fetchSimNetworks().catch(() => [] as SharedSensorNetwork[]),
      ])
      setHealth(h)
      setEnvs(envList)
      setRuns(runList)
      setNetworks(netList)
      if (envList.length > 0) {
        const pendingNet = consumePendingNetworkImport()
        let savedEnvId: string | null = pendingNet?.environmentId ?? loadSharedSimEnvironmentId()
        if (!savedEnvId) {
          try {
            savedEnvId = window.sessionStorage.getItem(STORAGE_ENV_KEY)
          } catch {
            savedEnvId = null
          }
        }
        const initialEnv = envList.find((e) => e.id === savedEnvId) ?? envList[0]
        if (fitOnFirstLoad && !hasFittedInitial.current) {
          hasFittedInitial.current = true
          onFitBounds(initialEnv.boundsWgs84)
        }
        setDraft((prev) => {
          let next = prev && envList.some((e) => e.id === prev.environmentId) ? prev : loadSavedDraft(initialEnv)
          if (pendingNet) {
            const matched = netList.find((x) => x.layoutId === pendingNet.layoutId)
            const rad = matched?.sensors.find((s) => s.type === 'radar') ?? matched?.sensors[0]
            if (matched && rad) {
              next = {
                ...next,
                environmentId: initialEnv.id,
                sensorNetworkId: matched.layoutId,
                radar: {
                  ...next.radar,
                  lon: rad.lon,
                  lat: rad.lat,
                  heightAglM: rad.mastAglM ?? next.radar.heightAglM,
                  maxRangeM: rad.maxRangeM ?? next.radar.maxRangeM,
                },
              }
              onNotice(
                `Imported primary radar from "${matched.name}" (single-threat sim uses 1 of ${matched.sensorCount} sensors).`,
              )
            }
          }
          return next
        })
        setWorldContext((prev) =>
          prev === DEFAULT_WORLD_CONTEXT_CONFIG
            ? loadSharedWorldContext(loadSavedWorldContext(initialEnv.id))
            : prev,
        )
      }
      if (runList.length > 0 && !activeJob) {
        setActiveJob(runList[0])
      }
    } catch (e) {
      if (allowAutoStart) {
        setStartingService(true)
        const boot = await startLocalSimService()
        setStartingService(false)
        if (boot.ok) {
          await refreshService(fitOnFirstLoad, false)
          return
        }
        setHealth(null)
        setError(boot.error || 'Could not start local 3D simulation service automatically.')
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

  const handleStartService = async () => {
    setStartingService(true)
    setError('')
    const boot = await startLocalSimService()
    setStartingService(false)
    if (boot.ok) {
      await refreshService(true, false)
    } else {
      setError(boot.error || 'Could not start local 3D simulation service.')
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

  // Persist draft & worldContext across panel switches so operators never lose placements
  useEffect(() => {
    if (!draft) return
    saveSharedSimEnvironmentId(draft.environmentId)
    try {
      window.sessionStorage.setItem(STORAGE_ENV_KEY, draft.environmentId)
      window.sessionStorage.setItem(draftStorageKey(draft.environmentId), JSON.stringify(draft))
    } catch {
      // ignore quota/private mode errors
    }
  }, [draft])

  useEffect(() => {
    if (!draft?.environmentId) return
    saveSharedWorldContext(worldContext)
    try {
      window.sessionStorage.setItem(worldStorageKey(draft.environmentId), JSON.stringify(worldContext))
    } catch {
      // ignore storage errors
    }
  }, [draft?.environmentId, worldContext])

  // Keep 2D MapLibre overlay synchronized with draft setup + optional completed result footprint + world context
  useEffect(() => {
    const result = showResultOverlay && activeJob?.status === 'completed' ? activeJob.resultOverlay : null
    onOverlayChange(
      mergeWorldContextOverlay(buildSimulationOverlay(selectedEnv, draft ?? undefined, result), worldPreview),
    )
  }, [selectedEnv, draft, activeJob, showResultOverlay, worldPreview, onOverlayChange])

  // Register interactive map click handler whenever a placement tool is active
  useEffect(() => {
    if (!activeTool || !selectedEnv || !draft) {
      registerMapClick(null)
      return
    }
    registerMapClick(([lng, lat]) => {
      if (!isPointInEnvBounds(lng, lat, selectedEnv.boundsWgs84)) {
        onNotice('Click inside the dashed amber environment boundary on the map.')
        return
      }
      const rLng = Number(lng.toFixed(6))
      const rLat = Number(lat.toFixed(6))
      setDraft((prev) => {
        if (!prev) return prev
        if (activeTool === 'radar') {
          onNotice(`Radar placed at ${rLat.toFixed(5)}°, ${rLng.toFixed(5)}°`)
          return { ...prev, radar: { ...prev.radar, lon: rLng, lat: rLat } }
        }
        if (activeTool === 'launcher') {
          onNotice(`Launcher placed at ${rLat.toFixed(5)}°, ${rLng.toFixed(5)}°`)
          return { ...prev, launcher: { ...prev.launcher, lon: rLng, lat: rLat } }
        }
        if (activeTool === 'protected') {
          onNotice(`Protected zone centered at ${rLat.toFixed(5)}°, ${rLng.toFixed(5)}°`)
          return { ...prev, protectedZone: { ...prev.protectedZone, lon: rLng, lat: rLat } }
        }
        if (activeTool === 'threat') {
          const next = [...prev.threat.waypoints, [rLng, rLat, defaultWaypointAgl] as [number, number, number]]
          onNotice(`Added threat waypoint T${next.length} (${defaultWaypointAgl} m AGL)`)
          return { ...prev, threat: { ...prev.threat, waypoints: next } }
        }
        return prev
      })
      if (activeTool !== 'threat') {
        onSelectTool(null)
      }
    })
    return () => registerMapClick(null)
  }, [activeTool, selectedEnv, draft, defaultWaypointAgl, registerMapClick, onSelectTool, onNotice])

  // Stream active job updates via Go SSE (with automatic polling fallback in zero-Docker mode)
  useEffect(() => {
    if (!activeJob || (activeJob.status !== 'running' && activeJob.status !== 'queued')) return
    let cancelled = false
    const unsub = subscribeSimRun(
      activeJob.jobId,
      (updated) => {
        if (cancelled) return
        setActiveJob(updated)
        setRuns((prev) => prev.map((r) => (r.jobId === updated.jobId ? updated : r)))
      },
      () => {
        void fetchSimRuns().then((list) => {
          if (!cancelled) setRuns(list)
        })
      },
    )
    return () => {
      cancelled = true
      unsub()
    }
  }, [activeJob?.jobId, activeJob?.status])

  const buildViewerHref = (job: SimRunJob) => buildSimViewerHref(job.viewerUrl)

  const handleRun = async () => {
    if (!draft || !health) return
    if (draft.threat.waypoints.length < 2) {
      setError('Add at least 2 threat waypoints on the map before running.')
      return
    }
    setError('')
    setPopupBlockedUrl(null)
    setSubmitting(true)
    onSelectTool(null)

    const jobId = generateJobId()
    try {
      const job = await startSimRun({ ...draft, worldContext }, jobId)
      setActiveJob(job)
      setRuns((prev) => [job, ...prev.filter((x) => x.jobId !== job.jobId)])
      if (autoOpen3D) {
        const targetUrl = buildViewerHref(job)
        if (!openSimViewerTab(targetUrl)) {
          setPopupBlockedUrl(targetUrl)
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Simulation failed to start.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleCancelRun = async () => {
    if (!activeJob || !isJobRunning) return
    setCancelling(true)
    setError('')
    try {
      const updated = await cancelSimRun(activeJob.jobId)
      setActiveJob(updated)
      setRuns((prev) => prev.map((r) => (r.jobId === updated.jobId ? updated : r)))
      onNotice(`Cancelled simulation ${activeJob.jobId.slice(-6)}.`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to cancel simulation.')
    } finally {
      setCancelling(false)
    }
  }

  const handleSelectEnvironment = (envId: string) => {
    const next = envs.find((e) => e.id === envId)
    if (!next) return
    onSelectTool(null)
    setActivePreset('default_uav')
    setDraft(loadSavedDraft(next))
    setWorldContext(loadSavedWorldContext(next.id))
    onFitBounds(next.boundsWgs84)
  }

  const handleApplyPreset = (presetId: SimTacticalPresetId) => {
    if (!selectedEnv) return
    onSelectTool(null)
    setActivePreset(presetId)
    setDraft((prev) => applyTacticalPreset(selectedEnv, presetId, prev))
    const meta = SIM_TACTICAL_PRESETS.find((p) => p.id === presetId)
    if (meta) onNotice(`Applied ${meta.label} (kept your map placements).`)
  }

  const handleThreatKindChange = (kind: string) => {
    if (!draft) return
    const speedMps = kind === 'ballistic_missile' ? 340 : kind === 'cruise_missile' ? 230 : 68
    const interceptorSpeedMps = kind === 'ballistic_missile' ? 500 : kind === 'cruise_missile' ? 380 : 295
    setDraft({
      ...draft,
      threat: {
        ...draft.threat,
        kind,
        speedMps,
        ballisticApogeeM: kind === 'ballistic_missile' ? (draft.threat.ballisticApogeeM ?? 1500) : draft.threat.ballisticApogeeM,
      },
      launcher: {
        ...draft.launcher,
        speedMps: interceptorSpeedMps,
      },
    })
  }

  const handleExportDraft = () => {
    if (!draft) return
    const blob = new Blob([JSON.stringify(draft, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${draft.environmentId}-${draft.threat.kind}-setup.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    onNotice('Exported scenario draft JSON.')
  }

  const handleImportDraftFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      const text = await file.text()
      const parsed = JSON.parse(text)
      if (!isValidDraftShape(parsed)) {
        setError('Invalid scenario draft JSON: missing radar, launcher, protected zone, or threat waypoints.')
        return
      }
      const targetEnv = envs.find((e) => e.id === parsed.environmentId)
      if (!targetEnv) {
        setError(`Imported draft targets unknown environment "${parsed.environmentId}".`)
        return
      }
      onSelectTool(null)
      setError('')
      setDraft(parsed)
      if (parsed.worldContext) {
        setWorldContext({ ...DEFAULT_WORLD_CONTEXT_CONFIG, ...parsed.worldContext })
      }
      onFitBounds(targetEnv.boundsWgs84)
      onNotice(`Imported scenario draft "${parsed.title || file.name}".`)
    } catch {
      setError('Could not parse JSON file. Select a valid exported scenario draft.')
    }
  }

  const handleLoadRunIntoDraft = async (job: SimRunJob) => {
    setCloningRunId(job.jobId)
    setError('')
    try {
      const src = await fetchSimReplaySourceDraft(job.jobId)
      if (src && isValidDraftShape(src)) {
        const targetEnv = envs.find((e) => e.id === src.environmentId)
        setDraft(src)
        if (src.worldContext) {
          setWorldContext({ ...DEFAULT_WORLD_CONTEXT_CONFIG, ...src.worldContext })
        }
        if (targetEnv) onFitBounds(targetEnv.boundsWgs84)
        onNotice(`Loaded run ${job.jobId.slice(-6)} into editor.`)
      } else if (draft) {
        setDraft({ ...draft, mode: job.mode, seed: job.seed })
        onNotice(`Copied mode (${job.mode}) and seed (${job.seed}) from run ${job.jobId.slice(-6)}.`)
      }
    } finally {
      setCloningRunId(null)
    }
  }

  return (
    <div className="map-drawer-pane">
      {/* Service Status & Environment */}
      <div className="map-card">
        <SimServiceStatus
          title="1. Verified Environment"
          readyLabel="Engine ready"
          versionLabel={health?.engineVersion?.replace('emad-sim-py-', 'v')}
          showAssetsLink
          loading={loading}
          startingService={startingService}
          connected={Boolean(health)}
          error={!health ? error : undefined}
          refreshAriaLabel="Reconnect to simulation hub"
          onRefresh={() => void refreshService(false)}
          onStartService={() => void handleStartService()}
          onRetryConnection={() => void refreshService(true, false)}
          warningBanner={
            health?.engineVersion === 'emad-sim-py-0.1.0' ? (
              <p className="text-xs ux-notice">
                Older engine <code>v0.1.0</code> is running — restart <code>{UNIFIED_SIM_HUB_CMD}</code> to enable
                ballistic arcs, hazard energy, and optimizer windows.
              </p>
            ) : undefined
          }
        />

        {envs.length > 0 && draft && selectedEnv && (
          <>
            <label className="block">
              <span>Prepared geographic environment</span>
              <select
                className="atlas-field"
                value={draft.environmentId}
                onChange={(e) => handleSelectEnvironment(e.target.value)}
              >
                {envs.map((env) => (
                  <option key={env.id} value={env.id}>
                    {env.title}
                  </option>
                ))}
              </select>
            </label>
            <p className="ux-muted">
              Manifest <code>{selectedEnv.manifestSha256.slice(0, 12)}…</code> · {selectedEnv.buildingCount.toLocaleString()}{' '}
              buildings · {selectedEnv.roadCount.toLocaleString()} roads
              {selectedEnv.hasGlb ? ' · 3D GLB' : ''}
              {selectedEnv.hasImagery ? ' · Sentinel-2' : ''}
            </p>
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
                title="Reset scenario placements and parameters to defaults"
                onClick={() => {
                  onSelectTool(null)
                  setActivePreset('default_uav')
                  setDraft(draftFromEnvironment(selectedEnv))
                  setWorldContext(DEFAULT_WORLD_CONTEXT_CONFIG)
                  onNotice('Reset scenario placements and parameters to environment defaults.')
                }}
              >
                Reset
              </button>
              <button
                type="button"
                className="ux-button sim-action-btn justify-center"
                onClick={() => importInputRef.current?.click()}
                title="Import a previously exported scenario setup JSON"
              >
                Import
              </button>
              <button
                type="button"
                className="ux-button sim-action-btn justify-center"
                onClick={handleExportDraft}
                title="Download current scenario setup as JSON"
              >
                Export
              </button>
              <input
                ref={importInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                aria-label="Import scenario draft JSON"
                onChange={(e) => void handleImportDraftFile(e)}
              />
            </div>

            <div className="pt-2 border-t border-edge space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium">Quick Tactical Presets</span>
                <span className="text-[11px] ux-muted">Keeps map placements</span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {SIM_TACTICAL_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="ux-button text-left"
                    data-primary={activePreset === preset.id || undefined}
                    aria-pressed={activePreset === preset.id}
                    title={preset.summary}
                    onClick={() => handleApplyPreset(preset.id)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            {networks.filter((n) => n.environmentId === draft.environmentId).length > 0 && (
              <div className="pt-2 border-t border-edge space-y-1">
                <span className="text-xs font-medium">Import Primary Radar (from Coverage)</span>
                <select
                  className="atlas-field"
                  value={draft.sensorNetworkId ?? ''}
                  onChange={(e) => {
                    const id = e.target.value
                    const net = networks.find((x) => x.layoutId === id)
                    if (!net) {
                      setDraft({ ...draft, sensorNetworkId: undefined })
                      return
                    }
                    const rad = net.sensors.find((s) => s.type === 'radar') ?? net.sensors[0]
                    if (rad) {
                      setDraft({
                        ...draft,
                        sensorNetworkId: net.layoutId,
                        radar: {
                          ...draft.radar,
                          lon: rad.lon,
                          lat: rad.lat,
                          heightAglM: rad.mastAglM ?? draft.radar.heightAglM,
                          maxRangeM: rad.maxRangeM ?? draft.radar.maxRangeM,
                        },
                      })
                      onNotice(
                        `Imported primary radar from "${net.name}" (single-threat sim uses 1 of ${net.sensorCount} sensors).`,
                      )
                    }
                  }}
                >
                  <option value="">— Use manual / default radar site —</option>
                  {networks
                    .filter((n) => n.environmentId === draft.environmentId)
                    .map((n) => (
                      <option key={n.layoutId} value={n.layoutId}>
                        {n.name} (primary radar of {n.sensorCount})
                      </option>
                    ))}
                </select>
              </div>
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
          collapsible
        />
      )}

      {/* Interactive Map Placement */}
      {draft && selectedEnv && (
        <>
          <div className="map-card">
            <div className="map-panel-section-head">
              <h3>3. Place on Map</h3>
              {activeTool && (
                <button type="button" className="ux-button sim-action-btn" onClick={() => onSelectTool(null)}>
                  Done placing
                </button>
              )}
            </div>
            <p className="ux-muted">
              Select a tool below, then click inside the dashed amber boundary on the map.
            </p>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  ['radar', 'Place Radar', SIM_LEGEND_COLORS.radar],
                  ['launcher', 'Place Launcher', SIM_LEGEND_COLORS.launcher],
                  ['protected', 'Protected Zone', SIM_LEGEND_COLORS.protected],
                  ['threat', '+ Waypoint', SIM_LEGEND_COLORS.threat],
                ] as const
              ).map(([id, label, color]) => (
                <button
                  key={id}
                  type="button"
                  className="ux-button sim-place-btn"
                  data-primary={activeTool === id || undefined}
                  aria-pressed={activeTool === id}
                  onClick={() => onSelectTool(activeTool === id ? null : id)}
                >
                  <i className="sim-place-dot" style={{ background: color }} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            {activeTool && (
              <p role="status" className="ux-notice">
                {activeTool === 'threat'
                  ? `Click on the map to append threat waypoints (${defaultWaypointAgl} m AGL). Click "Done placing" when finished.`
                  : `Click on the map inside the ${selectedEnv.title} boundary to move the ${activeTool} site.`}
              </p>
            )}

            {/* Threat Waypoints Summary & AGL Control */}
            <div className="pt-2 border-t border-edge space-y-2">
              <div className="flex items-center justify-between gap-2">
                <strong className="text-xs">
                  Threat Path ({draft.threat.waypoints.length} WP
                  {pathMetrics.distanceKm > 0
                    ? ` · ${pathMetrics.distanceKm.toFixed(1)} km · ~${Math.round(pathMetrics.durationS)}s`
                    : ''}
                  )
                </strong>
                <div className="flex gap-1">
                  <button
                    type="button"
                    className="ux-button sim-action-btn"
                    disabled={draft.threat.waypoints.length === 0}
                    onClick={() =>
                      setDraft({
                        ...draft,
                        threat: { ...draft.threat, waypoints: draft.threat.waypoints.slice(0, -1) },
                      })
                    }
                  >
                    Undo
                  </button>
                  <button
                    type="button"
                    className="ux-button sim-action-btn"
                    disabled={draft.threat.waypoints.length === 0}
                    onClick={() => {
                      setDraft({ ...draft, threat: { ...draft.threat, waypoints: [] } })
                      onSelectTool('threat')
                    }}
                  >
                    Redraw
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <label className="block col-span-2">
                  <span>Threat profile</span>
                  <select
                    className="atlas-field"
                    value={draft.threat.kind}
                    onChange={(e) => handleThreatKindChange(e.target.value)}
                  >
                    <option value="one_way_uav">One-Way Attack UAV (low-altitude cruise)</option>
                    <option value="cruise_missile">Cruise Missile (fast terrain-skimming)</option>
                    <option value="ballistic_missile">Ballistic Missile (high-arc terminal descent)</option>
                  </select>
                </label>
                <label className="block">
                  <span>Threat speed (m/s)</span>
                  <NumericInput
                    min={20}
                    max={650}
                    value={draft.threat.speedMps}
                    onCommit={(v) =>
                      setDraft({
                        ...draft,
                        threat: { ...draft.threat, speedMps: v },
                      })
                    }
                  />
                </label>
                {draft.threat.kind === 'ballistic_missile' ? (
                  <label className="block">
                    <span>Ballistic apogee (m)</span>
                    <NumericInput
                      min={300}
                      max={5000}
                      integer
                      value={draft.threat.ballisticApogeeM ?? 1500}
                      onCommit={(v) =>
                        setDraft({
                          ...draft,
                          threat: { ...draft.threat, ballisticApogeeM: v },
                        })
                      }
                    />
                  </label>
                ) : (
                  <label className="block">
                    <span>New WP alt (m AGL)</span>
                    <NumericInput
                      min={15}
                      max={3000}
                      integer
                      value={defaultWaypointAgl}
                      onCommit={(v) => setDefaultWaypointAgl(v)}
                    />
                  </label>
                )}
              </div>

              {draft.threat.waypoints.length > 0 && (
                <div className="max-h-36 overflow-y-auto space-y-1 pr-1">
                  {draft.threat.waypoints.map((wp, idx) => (
                    <div key={`${idx}-${wp[0].toFixed(4)}-${wp[1].toFixed(4)}`} className="sim-wp-row text-xs font-mono">
                      <span className="truncate">
                        T{idx + 1}: {wp[1].toFixed(4)}°, {wp[0].toFixed(4)}°
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        <NumericInput
                          aria-label={`Waypoint ${idx + 1} altitude AGL`}
                          className="atlas-field w-16 py-0.5 text-right font-mono"
                          min={15}
                          max={3000}
                          integer
                          value={Math.round(wp[2])}
                          onCommit={(v) => {
                            const next = draft.threat.waypoints.map((w, i) =>
                              i === idx ? ([w[0], w[1], v] as [number, number, number]) : w,
                            )
                            setDraft({ ...draft, threat: { ...draft.threat, waypoints: next } })
                          }}
                        />
                        <span className="text-[10px] ux-muted">m</span>
                        <button
                          type="button"
                          className="sim-wp-remove"
                          aria-label={`Remove waypoint T${idx + 1}`}
                          title={`Remove waypoint T${idx + 1}`}
                          onClick={() => {
                            const next = draft.threat.waypoints.filter((_, i) => i !== idx)
                            setDraft({ ...draft, threat: { ...draft.threat, waypoints: next } })
                          }}
                        >
                          <XIcon className="size-3" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2 pt-2 border-t border-edge">
              <label className="block">
                <span>Radar mast (m AGL)</span>
                <NumericInput
                  min={2}
                  max={200}
                  value={draft.radar.heightAglM}
                  onCommit={(v) =>
                    setDraft({
                      ...draft,
                      radar: { ...draft.radar, heightAglM: v },
                    })
                  }
                />
              </label>
              <label className="block">
                <span>Protected radius (m)</span>
                <NumericInput
                  min={100}
                  max={2500}
                  integer
                  value={draft.protectedZone.radiusM}
                  onCommit={(v) =>
                    setDraft({
                      ...draft,
                      protectedZone: { ...draft.protectedZone, radiusM: v },
                    })
                  }
                />
              </label>
            </div>

            <details className="pt-2 border-t border-edge">
              <summary className="cursor-pointer text-xs font-medium select-none">
                Advanced Radar &amp; Interceptor Tuning
              </summary>
              <div className="mt-2 space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <span>Radar range (m)</span>
                    <NumericInput
                      min={500}
                      max={15000}
                      integer
                      value={draft.radar.maxRangeM}
                      onCommit={(v) =>
                        setDraft({
                          ...draft,
                          radar: { ...draft.radar, maxRangeM: v },
                        })
                      }
                    />
                  </label>
                  <label className="block">
                    <span>Threat RCS (m²)</span>
                    <NumericInput
                      min={0.01}
                      max={20}
                      value={draft.threat.rcsM2}
                      onCommit={(v) =>
                        setDraft({
                          ...draft,
                          threat: { ...draft.threat, rcsM2: v },
                        })
                      }
                    />
                  </label>
                  <label className="block">
                    <span>Interceptor spd (m/s)</span>
                    <NumericInput
                      min={80}
                      max={900}
                      value={draft.launcher.speedMps}
                      onCommit={(v) =>
                        setDraft({
                          ...draft,
                          launcher: { ...draft.launcher, speedMps: v },
                        })
                      }
                    />
                  </label>
                  <label className="block">
                    <span>Interceptor range (m)</span>
                    <NumericInput
                      min={600}
                      max={15000}
                      integer
                      value={draft.launcher.maxRangeM}
                      onCommit={(v) =>
                        setDraft({
                          ...draft,
                          launcher: { ...draft.launcher, maxRangeM: v },
                        })
                      }
                    />
                  </label>
                </div>
                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={draft.radar.includeBuildingsInLos}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        radar: { ...draft.radar, includeBuildingsInLos: e.target.checked },
                      })
                    }
                  />
                  <span>Include OSM buildings in radar LOS masking</span>
                </label>
              </div>
            </details>

            {/* Compact 2D Map Overlay Legend */}
            <div className="pt-2 border-t border-edge flex flex-wrap gap-x-3 gap-y-1 text-[11px] ux-muted">
              <span className="inline-flex items-center gap-1">
                <i className="inline-block size-2 rounded-full" style={{ background: SIM_LEGEND_COLORS.rf_df }} /> Bounds
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block size-2 rounded-full" style={{ background: SIM_LEGEND_COLORS.radar }} /> Radar &amp; Range
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block size-2 rounded-full" style={{ background: SIM_LEGEND_COLORS.launcher }} /> Launcher &amp; Range
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block size-2 rounded-full" style={{ background: SIM_LEGEND_COLORS.protected }} /> Protected
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block size-2 rounded-full" style={{ background: SIM_LEGEND_COLORS.threat }} /> Threat / Earliest
              </span>
            </div>
          </div>

          {/* Wind, Shrapnel & Engagement Policy */}
          <div className="map-card">
            <div className="map-panel-section-head">
              <h3>4. Wind, Shrapnel &amp; Policy</h3>
            </div>

            <div className="map-subtabs" role="group" aria-label="Simulation policy mode">
              {(
                [
                  ['compare', 'Compare'],
                  ['earliest', 'Earliest'],
                  ['safe_window', 'Safe-Window'],
                ] as [SimRunMode, string][]
              ).map(([modeId, label]) => (
                <button
                  key={modeId}
                  type="button"
                  aria-pressed={draft.mode === modeId}
                  onClick={() => setDraft({ ...draft, mode: modeId })}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                className="ux-button sim-action-btn"
                data-primary={activeWindPreset === 'era5' || undefined}
                aria-pressed={activeWindPreset === 'era5'}
                onClick={() =>
                  setDraft({ ...draft, atmosphere: { windScale: 1.0, windAddEnuMps: [0, 0, 0] } })
                }
              >
                Exact ERA5
              </button>
              <button
                type="button"
                className="ux-button sim-action-btn"
                data-primary={activeWindPreset === 'shamal' || undefined}
                aria-pressed={activeWindPreset === 'shamal'}
                onClick={() =>
                  setDraft({ ...draft, atmosphere: { windScale: 1.0, windAddEnuMps: [14, -5, 0] } })
                }
              >
                Shamal (+14E, -5N)
              </button>
              <button
                type="button"
                className="ux-button sim-action-btn"
                data-primary={activeWindPreset === 'strong' || undefined}
                aria-pressed={activeWindPreset === 'strong'}
                onClick={() =>
                  setDraft({ ...draft, atmosphere: { windScale: 2.5, windAddEnuMps: [0, 0, 0] } })
                }
              >
                Strong 2.5×
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <label className="block">
                <span>Wind ×</span>
                <NumericInput
                  min={0}
                  max={8}
                  value={draft.atmosphere.windScale}
                  onCommit={(v) =>
                    setDraft({
                      ...draft,
                      atmosphere: { ...draft.atmosphere, windScale: v },
                    })
                  }
                />
              </label>
              <label className="block">
                <span>+East m/s</span>
                <NumericInput
                  min={-40}
                  max={40}
                  value={draft.atmosphere.windAddEnuMps[0]}
                  onCommit={(v) =>
                    setDraft({
                      ...draft,
                      atmosphere: {
                        ...draft.atmosphere,
                        windAddEnuMps: [v, draft.atmosphere.windAddEnuMps[1], draft.atmosphere.windAddEnuMps[2]],
                      },
                    })
                  }
                />
              </label>
              <label className="block">
                <span>+North m/s</span>
                <NumericInput
                  min={-40}
                  max={40}
                  value={draft.atmosphere.windAddEnuMps[1]}
                  onCommit={(v) =>
                    setDraft({
                      ...draft,
                      atmosphere: {
                        ...draft.atmosphere,
                        windAddEnuMps: [draft.atmosphere.windAddEnuMps[0], v, draft.atmosphere.windAddEnuMps[2]],
                      },
                    })
                  }
                />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span>Shrapnel fragments</span>
                <NumericInput
                  min={24}
                  max={500}
                  integer
                  value={draft.shrapnel.fragmentCount}
                  onCommit={(v) => setDraft({ ...draft, shrapnel: { fragmentCount: v } })}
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
                    aria-label="Randomize simulation seed"
                    title="Randomize seed"
                    onClick={() => setDraft({ ...draft, seed: Math.floor(Math.random() * 90000000) + 10000000 })}
                  >
                    <RefreshIcon className="size-3.5" />
                  </button>
                </div>
              </label>
            </div>

            <div className="pt-2 border-t border-edge space-y-1">
              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={draft.enableCivilianTraffic ?? true}
                  onChange={(e) => setDraft({ ...draft, enableCivilianTraffic: e.target.checked })}
                />
                <span>Airspace deconfliction (1.5 km civil airliner buffer)</span>
              </label>
              {worldContext.mode !== 'synthetic_baseline' && worldContext.enableTraffic && (
                <p className="text-[11px] ux-muted pl-5">
                  Uses live/archived OpenSky/AIS tracks from Section 2 when enabled.
                </p>
              )}
            </div>
          </div>

          {/* Latest Run Telemetry Summary */}
          {activeJob && (
            <div className="map-card space-y-1.5 text-xs">
              <div className="map-panel-section-head">
                <h3>
                  Latest Run <code>{activeJob.jobId.slice(-6)}</code> ({activeJob.status})
                </h3>
                <a
                  className="ux-button sim-action-btn"
                  href={buildViewerHref(activeJob)}
                  target="_blank"
                  rel="noreferrer"
                >
                  <span>Open 3D</span>
                  <ExternalLinkIcon className="size-3" />
                </a>
              </div>
              <p className="ux-muted">{activeJob.stage}</p>
              {activeJob.comparison?.safeWindowVsEarliest && (
                <p role="status" className="ux-notice">
                  Safe-Window vs Earliest: Buildings{' '}
                  <strong>
                    {activeJob.comparison.safeWindowVsEarliest.buildingHitsDelta >= 0 ? '+' : ''}
                    {activeJob.comparison.safeWindowVsEarliest.buildingHitsDelta}
                  </strong>{' '}
                  · Roads{' '}
                  <strong>
                    {activeJob.comparison.safeWindowVsEarliest.roadHitsDelta >= 0 ? '+' : ''}
                    {activeJob.comparison.safeWindowVsEarliest.roadHitsDelta}
                  </strong>{' '}
                  · Exposure{' '}
                  <strong>
                    {activeJob.comparison.safeWindowVsEarliest.urbanExposureReductionPct >= 0 ? '-' : '+'}
                    {Math.abs(activeJob.comparison.safeWindowVsEarliest.urbanExposureReductionPct).toFixed(1)}%
                  </strong>
                </p>
              )}
              {activeJob.summary?.exposure?.hazardousHits != null && (
                <p className="ux-muted font-mono text-[11px]">
                  Hazardous debris (≥80 J): <strong>{activeJob.summary.exposure.hazardousHits}</strong>
                  /{activeJob.summary.exposure.total}
                  {activeJob.summary.exposure.maxImpactEnergyJ != null
                    ? ` · Peak ${Math.round(activeJob.summary.exposure.maxImpactEnergyJ).toLocaleString()} J`
                    : ''}
                </p>
              )}
              {activeJob.summary?.exposure?.estimatedPopulationExposed != null && (
                <p className="ux-muted font-mono text-[11px]">
                  WorldPop exposed: <strong>~{activeJob.summary.exposure.estimatedPopulationExposed.toFixed(1)}</strong> residents
                  {activeJob.summary.roadImpact
                    ? ` · Blocked roads ${activeJob.summary.roadImpact.blockedRoadKm.toFixed(2)} km (+${activeJob.summary.roadImpact.emergencyDetourDelayS.toFixed(0)}s detour)`
                    : ''}
                </p>
              )}
              {activeJob.summary?.airspaceDeconfliction && (
                <p className="ux-muted font-mono text-[11px]">
                  Civil Airspace: <strong>{activeJob.summary.airspaceDeconfliction.warningLevel}</strong>
                  {activeJob.summary.airspaceDeconfliction.closestCallsign
                    ? ` (closest ${activeJob.summary.airspaceDeconfliction.closestCallsign} @ ${Math.round(activeJob.summary.airspaceDeconfliction.minHorizontalSeparationM ?? 0)}m)`
                    : ''}
                </p>
              )}
            </div>
          )}

          {/* Collapsible Recent Runs History */}
          {runs.length > 0 && (
            <div className="map-card">
              <div className="map-panel-section-head">
                <h3>Recent Runs ({runs.length})</h3>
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
                <div className="space-y-2">
                  {runs.slice(0, 6).map((job) => {
                    const delta = job.comparison?.safeWindowVsEarliest
                    const selected = activeJob?.jobId === job.jobId
                    return (
                      <div
                        key={job.jobId}
                        className="rounded border border-edge p-2 text-xs space-y-1"
                        style={selected ? { borderColor: 'var(--emad-link)' } : undefined}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            className="text-left font-medium underline"
                            onClick={() => setActiveJob(job)}
                          >
                            {job.jobId.slice(-6)} · {job.mode} · seed {job.seed}
                          </button>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              className="ux-button sim-action-btn"
                              disabled={cloningRunId === job.jobId}
                              onClick={() => void handleLoadRunIntoDraft(job)}
                              title="Clone this run's parameters into the setup editor"
                            >
                              {cloningRunId === job.jobId ? 'Loading…' : 'Load Draft'}
                            </button>
                            <a
                              href={buildViewerHref(job)}
                              target="_blank"
                              rel="noreferrer"
                              className="underline"
                            >
                              3D ↗
                            </a>
                          </div>
                        </div>
                        <p className="ux-muted">
                          {job.status === 'completed'
                            ? delta
                              ? `Buildings ${delta.buildingHitsDelta >= 0 ? '+' : ''}${delta.buildingHitsDelta} · Exposure ${delta.urbanExposureReductionPct >= 0 ? '-' : '+'}${Math.abs(delta.urbanExposureReductionPct).toFixed(1)}%`
                              : job.summary?.intercepted
                                ? `Intercepted at t=${job.summary.interceptTimeS}s · ${job.summary.exposure?.buildingHits ?? 0} building hits`
                                : 'Missed intercept'
                            : job.stage}
                        </p>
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
              <span className="font-mono truncate" title={`Seed ${draft.seed}`}>
                {draft.threat.waypoints.length} WP ·{' '}
                {draft.mode === 'compare' ? 'Compare' : draft.mode === 'earliest' ? 'Earliest' : 'Safe-Win'} · #{
                  draft.seed
                }
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <label className="inline-flex items-center gap-1 cursor-pointer" title="Automatically open 3D replay viewer when run finishes">
                  <input
                    type="checkbox"
                    checked={autoOpen3D}
                    onChange={(e) => setAutoOpen3D(e.target.checked)}
                  />
                  <span>Auto 3D</span>
                </label>
                <label className="inline-flex items-center gap-1 cursor-pointer" title="Show 2D shrapnel footprint ellipses on map">
                  <input
                    type="checkbox"
                    checked={showResultOverlay}
                    onChange={(e) => setShowResultOverlay(e.target.checked)}
                  />
                  <span>Ellipses</span>
                </label>
              </div>
            </div>

            {popupBlockedUrl && (
              <div role="status" className="ux-notice flex items-center justify-between gap-2 text-xs">
                <span>Browser blocked the popup tab.</span>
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
              <p role="alert" className="ux-notice text-xs">
                {error}
              </p>
            )}

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="ux-button flex-1 justify-center"
                data-primary="true"
                disabled={!health || submitting || draft.threat.waypoints.length < 2}
                onClick={() => void handleRun()}
              >
                <RadarIcon className="size-4" />
                <span>
                  {submitting
                    ? 'Starting…'
                    : autoOpen3D
                      ? 'Run & Open 3D'
                      : 'Run Simulation'}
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
                  title="Re-open latest completed simulation in 3D viewer"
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
