import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import type { FeatureCollection } from 'geojson'
import { ExternalLinkIcon, SignalIcon, XIcon } from '@/components/icons'
import {
  NumericInput,
  SIM_LEGEND_COLORS,
  SimPanelErrorBoundary,
  SimServiceStatus,
  UNIFIED_SIM_HUB_ADDR,
  loadSharedSimEnvironmentId,
  loadSharedWorldContext,
  openSimViewerTab,
  saveSharedSimEnvironmentId,
  saveSharedWorldContext,
  setPendingNetworkImport,
} from './SimPanelShared'
import {
  COV_TACTICAL_PRESETS,
  applyCovPreset,
  buildCoverageOverlay,
  buildSimViewerHref,
  cloneCovDraft,
  exportCovNetwork,
  fetchCovEnvironments,
  fetchCovHealth,
  fetchCovRuns,
  findCovAdversarialRoute,
  isPointInCovBounds,
  restartLocalCovService,
  startCovRun,
  startLocalCovService,
  subscribeCovRun,
  type CovAdversarialRoute,
  type CovEnvironment,
  type CovHealth,
  type CovPlacementTool,
  type CovPresetId,
  type CovRunJob,
  type CovSensorType,
  type CovSetupDraft,
} from './coverageClient'
import { WorldContextSelector } from './WorldContextSelector'
import {
  DEFAULT_WORLD_CONTEXT_CONFIG,
  mergeWorldContextOverlay,
  type WorldContextConfig,
  type WorldContextPreviewResponse,
} from './worldContextClient'

interface CoverageSetupPanelProps {
  activeTool: CovPlacementTool
  onSelectTool: (tool: CovPlacementTool) => void
  onOverlayChange: (overlay: FeatureCollection) => void
  onFitBounds: (bounds: [number, number, number, number]) => void
  onNotice: (message: string) => void
  registerMapClick: (handler: ((point: [number, number]) => void) | null) => void
  onOpenSimPanel?: (panel: 'simulate' | 'coverage' | 'salvo' | 'bench', label: string) => void
}

const covDraftStorageKey = (envId: string) => `emad:cov-setup-draft:v1:${envId}`

function generateCovJobId(): string {
  const hex =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Array.from({ length: 12 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  return `covjob_${hex}`
}

function isValidCovDraftShape(raw: unknown): raw is CovSetupDraft {
  if (!raw || typeof raw !== 'object') return false
  const d = raw as Partial<CovSetupDraft>
  return (
    typeof d.environmentId === 'string' &&
    Array.isArray(d.sensors) &&
    Array.isArray(d.assets) &&
    Array.isArray(d.routes) &&
    Boolean(d.threat && typeof d.threat.rcsM2 === 'number') &&
    Boolean(d.weather && typeof d.weather.visibilityKm === 'number') &&
    Boolean(d.optimizer && typeof d.optimizer.enabled === 'boolean')
  )
}

function loadSavedCovDraft(env: CovEnvironment): CovSetupDraft {
  try {
    const raw = window.sessionStorage.getItem(covDraftStorageKey(env.id))
    if (raw) {
      const parsed = JSON.parse(raw)
      if (isValidCovDraftShape(parsed) && parsed.environmentId === env.id) {
        return parsed
      }
    }
  } catch {
    // ignore storage errors
  }
  return cloneCovDraft(env.defaults)
}

const SENSOR_BADGE_COLOR: Record<CovSensorType, string> = {
  radar: SIM_LEGEND_COLORS.radar,
  eo_ir: SIM_LEGEND_COLORS.eo_ir,
  acoustic: SIM_LEGEND_COLORS.acoustic,
}

export function CoverageSetupPanel(props: CoverageSetupPanelProps) {
  return (
    <SimPanelErrorBoundary panelName="Sensor Coverage">
      <CoverageSetupPanelInner {...props} />
    </SimPanelErrorBoundary>
  )
}

function CoverageSetupPanelInner({
  activeTool,
  onSelectTool,
  onOverlayChange,
  onFitBounds,
  onNotice,
  registerMapClick,
  onOpenSimPanel,
}: CoverageSetupPanelProps) {
  const [health, setHealth] = useState<CovHealth | null>(null)
  const [envs, setEnvs] = useState<CovEnvironment[]>([])
  const [draft, setDraft] = useState<CovSetupDraft | null>(null)
  const [runs, setRuns] = useState<CovRunJob[]>([])
  const [activeJob, setActiveJob] = useState<CovRunJob | null>(null)
  const [overlayMode, setOverlayMode] = useState<'optimized' | 'baseline' | 'both'>('optimized')
  const [showResultOverlay, setShowResultOverlay] = useState(true)
  const [autoOpen3D, setAutoOpen3D] = useState(true)
  const [popupBlockedUrl, setPopupBlockedUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [startingService, setStartingService] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [activePreset, setActivePreset] = useState<CovPresetId>('baseline_multimodal')
  const [selectedSensorId, setSelectedSensorId] = useState<string | null>(null)
  const [routeAglM, setRouteAglM] = useState(40)
  const [stealthRoute, setStealthRoute] = useState<CovAdversarialRoute | null>(null)
  const [stealthBusy, setStealthBusy] = useState(false)
  const [exportStatus, setExportStatus] = useState('')
  const [exportedNetwork, setExportedNetwork] = useState<{
    layoutId: string
    name: string
    environmentId: string
    sensorCount: number
  } | null>(null)
  const [runsExpanded, setRunsExpanded] = useState(false)
  const [worldContext, setWorldContext] = useState<WorldContextConfig>(() =>
    loadSharedWorldContext(DEFAULT_WORLD_CONTEXT_CONFIG),
  )
  const [worldPreview, setWorldPreview] = useState<WorldContextPreviewResponse | null>(null)
  const hasFittedInitial = useRef(false)
  const importInputRef = useRef<HTMLInputElement | null>(null)

  const selectedEnv = useMemo(
    () => envs.find((e) => e.id === draft?.environmentId) ?? envs[0],
    [envs, draft?.environmentId],
  )

  const isJobRunning = Boolean(activeJob && (activeJob.status === 'running' || activeJob.status === 'queued'))

  const refreshService = async (fitOnFirstLoad = false, allowAutoStart = false) => {
    setLoading(true)
    setError('')
    try {
      const [h, envList, runList] = await Promise.all([
        fetchCovHealth(),
        fetchCovEnvironments(),
        fetchCovRuns(),
      ])
      setHealth(h)
      setEnvs(envList)
      setRuns(runList)
      if (envList.length > 0) {
        const sharedEnvId = loadSharedSimEnvironmentId()
        const initialEnv = envList.find((e) => e.id === sharedEnvId) ?? envList[0]
        if (fitOnFirstLoad && !hasFittedInitial.current) {
          hasFittedInitial.current = true
          onFitBounds(initialEnv.boundsWgs84)
        }
        setDraft((prev) =>
          prev && envList.some((e) => e.id === prev.environmentId) ? prev : loadSavedCovDraft(initialEnv),
        )
      }
      if (runList.length > 0 && !activeJob) {
        setActiveJob(runList[0])
      }
    } catch (e) {
      if (allowAutoStart) {
        setStartingService(true)
        const boot = await startLocalCovService()
        setStartingService(false)
        if (boot.ok) {
          await refreshService(fitOnFirstLoad, false)
          return
        }
        setHealth(null)
        setError(boot.error || 'Could not start local Sensor Coverage service automatically.')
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
    const boot = await startLocalCovService()
    setStartingService(false)
    if (boot.ok) {
      await refreshService(true, false)
    } else {
      setError(boot.error || 'Could not start local Sensor Coverage service.')
    }
  }

  const handleRestartService = async () => {
    setStartingService(true)
    setError('')
    const boot = await restartLocalCovService()
    setStartingService(false)
    if (boot.ok) {
      await refreshService(false, false)
      onNotice('Sensor Coverage engine restarted.')
    } else {
      setError(boot.error || 'Could not restart Sensor Coverage service automatically.')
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

  // Persist Coverage draft and shared simulation context across tab switches
  useEffect(() => {
    if (!draft) return
    saveSharedSimEnvironmentId(draft.environmentId)
    try {
      window.sessionStorage.setItem(covDraftStorageKey(draft.environmentId), JSON.stringify(draft))
    } catch {
      // ignore storage errors
    }
  }, [draft])

  useEffect(() => {
    saveSharedWorldContext(worldContext)
  }, [worldContext])

  // Keep 2D MapLibre overlay synchronized with draft + completed blind-spot polygons + stealth path + world context
  useEffect(() => {
    const result = showResultOverlay && activeJob?.status === 'completed' ? activeJob.resultOverlay : null
    onOverlayChange(
      mergeWorldContextOverlay(
        buildCoverageOverlay(selectedEnv, draft ?? undefined, result, overlayMode, stealthRoute),
        worldPreview,
      ),
    )
  }, [selectedEnv, draft, activeJob, showResultOverlay, overlayMode, stealthRoute, worldPreview, onOverlayChange])

  // Interactive map placement clicks
  useEffect(() => {
    if (!activeTool || !selectedEnv || !draft) {
      registerMapClick(null)
      return
    }
    registerMapClick(([lng, lat]) => {
      if (!isPointInCovBounds(lng, lat, selectedEnv.boundsWgs84)) {
        onNotice('Click inside the dashed amber environment boundary on the map.')
        return
      }
      const rLng = Number(lng.toFixed(6))
      const rLat = Number(lat.toFixed(6))
      setDraft((prev) => {
        if (!prev) return prev
        if (activeTool === 'add-radar' || activeTool === 'add-eo_ir' || activeTool === 'add-acoustic') {
          if (prev.sensors.length >= 16) {
            onNotice('Maximum 16 sensors reached.')
            return prev
          }
          const stype: CovSensorType =
            activeTool === 'add-radar' ? 'radar' : activeTool === 'add-eo_ir' ? 'eo_ir' : 'acoustic'
          const defaults = selectedEnv.sensorDefaults[stype]
          const count = prev.sensors.filter((s) => s.type === stype).length + 1
          const id = `${stype === 'eo_ir' ? 'eo' : stype}-${Date.now().toString(36).slice(-4)}`
          const label = `${stype === 'eo_ir' ? 'EO/IR' : stype === 'radar' ? 'Radar' : 'Acoustic'} ${count}`
          onNotice(`Added ${label} at ${rLat.toFixed(5)}°, ${rLng.toFixed(5)}°`)
          return {
            ...prev,
            sensors: [
              ...prev.sensors,
              {
                id,
                type: stype,
                label,
                lon: rLng,
                lat: rLat,
                mastAglM: defaults.mastAglM,
                maxRangeM: defaults.maxRangeM,
                minElevationDeg: defaults.minElevationDeg,
                clutterFloorAglM: defaults.clutterFloorAglM,
                sectorCenterDeg: 0,
                sectorWidthDeg: 360,
                locked: false,
              },
            ],
          }
        }
        if (activeTool === 'add-jammer') {
          const jammers = [...(prev.jammers ?? [])]
          jammers.push({
            id: `jammer-${jammers.length + 1}`,
            label: `EW Jammer ${jammers.length + 1}`,
            lon: rLng,
            lat: rLat,
            aglM: 180,
            erpRatio: 16,
            beamWidthDeg: 36,
          })
          onNotice(`Placed Stand-Off EW Jammer at ${rLat.toFixed(5)}°, ${rLng.toFixed(5)}°`)
          return { ...prev, jammers }
        }
        if (activeTool === 'asset') {
          const nextAssets = prev.assets.length
            ? prev.assets.map((a, idx) => (idx === 0 ? { ...a, lon: rLng, lat: rLat } : a))
            : [{ id: 'asset-1', label: 'Defended site', lon: rLng, lat: rLat, warningRadiusM: 2500, priority: 4 }]
          onNotice(`Moved defended asset to ${rLat.toFixed(5)}°, ${rLng.toFixed(5)}°`)
          return { ...prev, assets: nextAssets }
        }
        if (activeTool === 'route-pt') {
          const routes = [...prev.routes]
          if (!routes.length) {
            routes.push({
              id: 'route-custom',
              label: 'Custom ingress route',
              speedMps: 65,
              points: [[rLng, rLat, routeAglM]],
            })
          } else {
            const last = routes[routes.length - 1]
            routes[routes.length - 1] = {
              ...last,
              points: [...last.points, [rLng, rLat, routeAglM]],
            }
          }
          onNotice(`Added ingress point (${routeAglM} m AGL)`)
          return { ...prev, routes }
        }
        return prev
      })
      if (activeTool === 'asset') onSelectTool(null)
    })
    return () => registerMapClick(null)
  }, [activeTool, selectedEnv, draft, routeAglM, registerMapClick, onSelectTool, onNotice])

  // Stream running/queued job updates via Go SSE (with automatic polling fallback)
  useEffect(() => {
    if (!activeJob || (activeJob.status !== 'running' && activeJob.status !== 'queued')) return
    let cancelled = false
    const unsub = subscribeCovRun(
      activeJob.jobId,
      (updated) => {
        if (cancelled) return
        setActiveJob(updated)
        setRuns((prev) => prev.map((r) => (r.jobId === updated.jobId ? updated : r)))
      },
      () => {
        void fetchCovRuns().then((list) => {
          if (!cancelled) setRuns(list)
        })
      },
    )
    return () => {
      cancelled = true
      unsub()
    }
  }, [activeJob?.jobId, activeJob?.status])

  const buildViewerHref = (job: CovRunJob) => buildSimViewerHref(job.viewerUrl)

  const handleRun = async () => {
    if (!draft || !health) return
    if (draft.sensors.length === 0) {
      setError('Place at least one sensor inside the environment before running.')
      return
    }
    setError('')
    setPopupBlockedUrl(null)
    setSubmitting(true)
    onSelectTool(null)

    const jobId = generateCovJobId()
    try {
      const job = await startCovRun({ ...draft, worldContext }, jobId)
      setActiveJob(job)
      setRuns((prev) => [job, ...prev.filter((x) => x.jobId !== job.jobId)])
      if (autoOpen3D) {
        const targetUrl = buildViewerHref(job)
        if (!openSimViewerTab(targetUrl)) {
          setPopupBlockedUrl(targetUrl)
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Coverage study failed to start.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleSelectEnvironment = (envId: string) => {
    const next = envs.find((e) => e.id === envId)
    if (!next) return
    onSelectTool(null)
    setActivePreset('baseline_multimodal')
    setSelectedSensorId(null)
    setStealthRoute(null)
    setDraft(loadSavedCovDraft(next))
    onFitBounds(next.boundsWgs84)
  }

  const handleApplyPreset = (presetId: CovPresetId) => {
    if (!selectedEnv) return
    onSelectTool(null)
    setActivePreset(presetId)
    setDraft(applyCovPreset(selectedEnv, presetId))
    const meta = COV_TACTICAL_PRESETS.find((p) => p.id === presetId)
    if (meta) onNotice(`Loaded coverage preset: ${meta.label}`)
  }

  const handleAdoptOptimizedSites = () => {
    if (!draft || !selectedEnv || !activeJob?.summary?.optimizedSensors?.length) return
    const optById = new Map(activeJob.summary.optimizedSensors.map((s) => [s.id, s]))
    const updated = draft.sensors.map((s) => {
      const match = optById.get(s.id)
      return match ? { ...s, lon: match.lon, lat: match.lat } : s
    })
    for (const os of activeJob.summary.optimizedSensors) {
      if (!updated.some((s) => s.id === os.id)) {
        const defaults = selectedEnv.sensorDefaults[os.type]
        updated.push({
          id: os.id,
          type: os.type,
          label: os.label,
          lon: os.lon,
          lat: os.lat,
          mastAglM: defaults.mastAglM,
          maxRangeM: defaults.maxRangeM,
          minElevationDeg: defaults.minElevationDeg,
          clutterFloorAglM: defaults.clutterFloorAglM,
          sectorCenterDeg: 0,
          sectorWidthDeg: 360,
          locked: false,
        })
      }
    }
    setDraft({
      ...draft,
      sensors: updated,
      optimizer: { ...draft.optimizer, extraSensors: 0 },
    })
    onNotice('Adopted optimized sensor sites onto the 2D map draft.')
  }

  const handleFindStealthPath = async () => {
    if (!draft || !health) return
    setStealthBusy(true)
    setError('')
    try {
      const asset = draft.assets[0]
      const res = await findCovAdversarialRoute({
        environmentId: draft.environmentId,
        aglM: draft.mapLayerAglM,
        speedMps: 65,
        includeBuildings: draft.includeBuildings,
        rcsM2: draft.threat.rcsM2,
        visibilityKm: draft.weather.visibilityKm,
        surfaceWindMps: draft.weather.surfaceWindMps,
        assetLon: asset?.lon,
        assetLat: asset?.lat,
        jammers: draft.jammers ?? [],
        sensors: draft.sensors,
        worldContext,
      })
      setStealthRoute(res)
      onNotice(
        `Stealth path @ ${res.aglM}m AGL: ${(res.stealthFraction * 100).toFixed(0)}% blind, ${res.warningTimeS}s warning`,
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Adversarial route solver failed.')
    } finally {
      setStealthBusy(false)
    }
  }

  const handleExportNetwork = async () => {
    if (!draft || !health) return
    setExportStatus('Exporting network…')
    try {
      const optSensors = activeJob?.status === 'completed' ? activeJob.summary?.optimizedSensors : undefined
      const netName = `${draft.title}${optSensors?.length ? ' (Optimized)' : ''}`
      const saved = await exportCovNetwork({
        environmentId: draft.environmentId,
        jobId: activeJob?.status === 'completed' ? activeJob.jobId : undefined,
        name: netName,
        sensors: optSensors?.length ? undefined : draft.sensors,
      })
      setExportedNetwork({
        layoutId: saved.layoutId,
        name: netName,
        environmentId: draft.environmentId,
        sensorCount: saved.sensorCount,
      })
      setExportStatus(`Saved "${netName}" (${saved.sensorCount} sensors).`)
      onNotice(`Exported sensor network (${saved.sensorCount} sensors) — ready in Salvo & Simulate.`)
    } catch (e) {
      setExportStatus(e instanceof Error ? e.message : 'Export failed.')
    }
  }

  const handleJumpWithNetwork = (target: 'salvo' | 'simulate') => {
    if (!exportedNetwork || !onOpenSimPanel) return
    setPendingNetworkImport({
      layoutId: exportedNetwork.layoutId,
      name: exportedNetwork.name,
      environmentId: exportedNetwork.environmentId,
    })
    onOpenSimPanel(target, target === 'salvo' ? 'Salvo Defense' : '3D Simulation')
  }

  const handleExportDraft = () => {
    if (!draft) return
    const blob = new Blob([JSON.stringify(draft, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${draft.environmentId}-coverage-setup.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    onNotice('Exported sensor coverage study JSON.')
  }

  const handleImportDraftFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      const parsed = JSON.parse(await file.text())
      if (!isValidCovDraftShape(parsed)) {
        setError('Invalid coverage JSON: missing environment, sensors, assets, or optimizer fields.')
        return
      }
      const targetEnv = envs.find((e) => e.id === parsed.environmentId)
      if (!targetEnv) {
        setError(`Imported coverage draft targets unknown environment "${parsed.environmentId}".`)
        return
      }
      onSelectTool(null)
      setError('')
      setDraft(parsed)
      if (parsed.worldContext) {
        setWorldContext({ ...DEFAULT_WORLD_CONTEXT_CONFIG, ...parsed.worldContext })
      }
      onFitBounds(targetEnv.boundsWgs84)
      onNotice(`Imported coverage draft "${parsed.title || file.name}".`)
    } catch {
      setError('Could not parse JSON file. Select a valid exported coverage draft.')
    }
  }

  const activeSensor = draft?.sensors.find((s) => s.id === selectedSensorId) ?? null

  return (
    <div className="map-drawer-pane">
      {/* 1. Service Status, Environment & Presets */}
      <div className="map-card">
        <SimServiceStatus
          title="1. Coverage & Environment"
          readyLabel="Coverage ready"
          versionLabel={health?.engineVersion?.replace('emad-cov-py-', 'v')}
          viewerHref={health ? `${health.viewerOrigin}/?mapOrigin=${encodeURIComponent(window.location.origin)}` : undefined}
          loading={loading}
          startingService={startingService}
          connected={Boolean(health)}
          error={!health ? error : undefined}
          refreshAriaLabel="Reconnect to coverage hub"
          onRefresh={() => void refreshService(false)}
          onStartService={() => void handleStartService()}
          onRetryConnection={() => void refreshService(true, false)}
          warningBanner={
            health && (!health.capabilities || !health.capabilities.includes('los-profile')) ? (
              <div className="ux-notice flex items-center justify-between gap-2 text-xs">
                <span>
                  Coverage engine needs restart to activate LOS cross-sections &amp; 3D test-sensor sandbox.
                </span>
                <button
                  type="button"
                  className="ux-button sim-action-btn"
                  disabled={startingService}
                  onClick={() => void handleRestartService()}
                >
                  Restart
                </button>
              </div>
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
              Manifest <code>{selectedEnv.manifestSha256?.slice(0, 12) ?? '—'}…</code> ·{' '}
              {(selectedEnv.buildingCount ?? 0).toLocaleString()} buildings
              {selectedEnv.obstructionGrid?.cellM != null ? ` · ${selectedEnv.obstructionGrid.cellM} m LOS raster` : ''}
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
                title="Reset coverage sensors and parameters to defaults"
                onClick={() => {
                  onSelectTool(null)
                  setSelectedSensorId(null)
                  setStealthRoute(null)
                  setDraft(cloneCovDraft(selectedEnv.defaults))
                  setActivePreset('baseline_multimodal')
                  onNotice('Reset coverage sensors and parameters to defaults.')
                }}
              >
                Reset
              </button>
              <button
                type="button"
                className="ux-button sim-action-btn justify-center"
                title="Import a previously exported coverage setup JSON"
                onClick={() => importInputRef.current?.click()}
              >
                Import
              </button>
              <button
                type="button"
                className="ux-button sim-action-btn justify-center"
                title="Download current coverage setup as JSON"
                onClick={handleExportDraft}
              >
                Export
              </button>
              <input
                ref={importInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                aria-label="Import coverage draft JSON"
                onChange={(e) => void handleImportDraftFile(e)}
              />
            </div>

            <div className="pt-2 border-t border-edge space-y-1.5">
              <span className="text-xs font-medium">Quick Coverage Presets</span>
              <div className="grid grid-cols-2 gap-1.5">
                {COV_TACTICAL_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="ux-button text-center leading-tight"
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

      {draft && selectedEnv && (
        <>
          {/* 3. Map Placement & Sensor Roster */}
          <div className="map-card">
            <div className="map-panel-section-head">
              <h3>3. Sensors &amp; Map Placement ({draft.sensors.length})</h3>
              {activeTool && (
                <button type="button" className="ux-button sim-action-btn" onClick={() => onSelectTool(null)}>
                  Done placing
                </button>
              )}
            </div>
            <p className="ux-muted">
              Select a tool below, then click inside the dashed amber boundary on the map.
            </p>
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  ['add-radar', '+ Radar', SIM_LEGEND_COLORS.radar],
                  ['add-eo_ir', '+ EO/IR', SIM_LEGEND_COLORS.eo_ir],
                  ['add-acoustic', '+ Acoustic', SIM_LEGEND_COLORS.acoustic],
                  ['add-jammer', '+ EW Jammer', SIM_LEGEND_COLORS.jammer],
                  ['asset', 'Move Asset', SIM_LEGEND_COLORS.protected],
                  ['route-pt', '+ Ingress Pt', SIM_LEGEND_COLORS.rf_df],
                ] as const
              ).map(([toolId, label, color]) => (
                <button
                  key={toolId}
                  type="button"
                  className="ux-button sim-place-btn"
                  aria-pressed={activeTool === toolId}
                  data-primary={activeTool === toolId || undefined}
                  onClick={() => onSelectTool(activeTool === toolId ? null : toolId)}
                >
                  <i className="sim-place-dot" style={{ background: color }} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              ))}
            </div>
            {activeTool === 'route-pt' && (
              <div className="flex items-center gap-2 pt-1">
                <label htmlFor="cov-route-agl" className="text-xs ux-muted">
                  New pt AGL (m):
                </label>
                <NumericInput
                  id="cov-route-agl"
                  className="atlas-field font-mono w-20"
                  min={10}
                  max={1000}
                  integer
                  value={routeAglM}
                  onCommit={setRouteAglM}
                />
                <button
                  type="button"
                  className="ux-button sim-action-btn"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      routes: [
                        ...draft.routes,
                        { id: `route-${draft.routes.length + 1}`, label: `Ingress ${draft.routes.length + 1}`, speedMps: 65, points: [] },
                      ],
                    })
                  }
                >
                  New route
                </button>
              </div>
            )}

            {/* Sensor roster list */}
            <div className="space-y-1 pt-1">
              {draft.sensors.map((s) => {
                const isSelected = selectedSensorId === s.id
                return (
                  <div
                    key={s.id}
                    className="sim-wp-row text-xs"
                    style={{ borderColor: isSelected ? 'var(--emad-link)' : undefined }}
                  >
                    <button
                      type="button"
                      className="flex items-center gap-1.5 text-left flex-1 min-w-0"
                      onClick={() => setSelectedSensorId(isSelected ? null : s.id)}
                      title="Click to tune mast, range, and sector"
                    >
                      <span
                        className="inline-block size-2.5 rounded-full shrink-0"
                        style={{ background: SENSOR_BADGE_COLOR[s.type] }}
                      />
                      <span className="font-medium truncate">{s.label}</span>
                      <span className="ux-muted font-mono text-[11px] shrink-0">
                        {(s.maxRangeM / 1000).toFixed(1)}km · {s.mastAglM}m
                      </span>
                    </button>
                    <label className="flex items-center gap-1 text-[11px] cursor-pointer shrink-0" title="Lock site so optimizer keeps it fixed">
                      <input
                        type="checkbox"
                        checked={s.locked}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            sensors: draft.sensors.map((x) => (x.id === s.id ? { ...x, locked: e.target.checked } : x)),
                          })
                        }
                      />
                      Lock
                    </label>
                    <button
                      type="button"
                      className="sim-wp-remove"
                      disabled={draft.sensors.length <= 1}
                      aria-label={`Remove ${s.label}`}
                      title={`Remove ${s.label}`}
                      onClick={() => {
                        setDraft({ ...draft, sensors: draft.sensors.filter((x) => x.id !== s.id) })
                        if (selectedSensorId === s.id) setSelectedSensorId(null)
                      }}
                    >
                      <XIcon className="size-3" />
                    </button>
                  </div>
                )
              })}
            </div>

            {activeSensor && (
              <div className="rounded-md border border-edge p-2 space-y-2 mt-1 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">Tune: {activeSensor.label}</span>
                  <button
                    type="button"
                    className="sim-wp-remove"
                    aria-label="Close sensor tuning"
                    onClick={() => setSelectedSensorId(null)}
                  >
                    <XIcon className="size-3" />
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <span>Mast AGL (m)</span>
                    <NumericInput
                      min={2}
                      max={100}
                      value={activeSensor.mastAglM}
                      onCommit={(v) =>
                        setDraft({
                          ...draft,
                          sensors: draft.sensors.map((x) => (x.id === activeSensor.id ? { ...x, mastAglM: v } : x)),
                        })
                      }
                    />
                  </label>
                  <label className="block">
                    <span>Nominal Range (m)</span>
                    <NumericInput
                      min={500}
                      max={25000}
                      integer
                      value={activeSensor.maxRangeM}
                      onCommit={(v) =>
                        setDraft({
                          ...draft,
                          sensors: draft.sensors.map((x) => (x.id === activeSensor.id ? { ...x, maxRangeM: v } : x)),
                        })
                      }
                    />
                  </label>
                  <label className="block">
                    <span>Sector Width (°)</span>
                    <NumericInput
                      min={15}
                      max={360}
                      integer
                      value={activeSensor.sectorWidthDeg}
                      onCommit={(v) =>
                        setDraft({
                          ...draft,
                          sensors: draft.sensors.map((x) =>
                            x.id === activeSensor.id ? { ...x, sectorWidthDeg: v } : x,
                          ),
                        })
                      }
                    />
                  </label>
                  <label className="block">
                    <span>Sector Azimuth (°)</span>
                    <NumericInput
                      min={0}
                      max={359}
                      integer
                      value={activeSensor.sectorCenterDeg}
                      onCommit={(v) =>
                        setDraft({
                          ...draft,
                          sensors: draft.sensors.map((x) =>
                            x.id === activeSensor.id ? { ...x, sectorCenterDeg: v } : x,
                          ),
                        })
                      }
                    />
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* 4. Threat, Weather & Optimizer */}
          <div className="map-card">
            <div className="map-panel-section-head">
              <h3>4. Threat, Weather &amp; Optimizer</h3>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span>Threat RCS (m²)</span>
                <NumericInput
                  min={0.005}
                  max={20}
                  value={draft.threat.rcsM2}
                  onCommit={(v) => setDraft({ ...draft, threat: { ...draft.threat, rcsM2: v } })}
                />
              </label>
              <label className="block">
                <span>Visibility (km · EO/IR)</span>
                <NumericInput
                  min={0.5}
                  max={30}
                  value={draft.weather.visibilityKm}
                  onCommit={(v) => setDraft({ ...draft, weather: { ...draft.weather, visibilityKm: v } })}
                />
              </label>
              <label className="block">
                <span>Map Blind-Spot AGL (m)</span>
                <select
                  className="atlas-field"
                  value={draft.mapLayerAglM}
                  onChange={(e) => setDraft({ ...draft, mapLayerAglM: Number(e.target.value) })}
                >
                  {(draft.layers ?? []).map((l) => (
                    <option key={l.aglM} value={l.aglM}>
                      {l.aglM} m AGL (w={l.weight})
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span>Extra Gap-Fillers</span>
                <NumericInput
                  min={0}
                  max={6}
                  integer
                  value={draft.optimizer.extraSensors}
                  onCommit={(v) =>
                    setDraft({
                      ...draft,
                      optimizer: { ...draft.optimizer, extraSensors: v },
                    })
                  }
                />
              </label>
            </div>

            {draft.optimizer.extraSensors > 0 && (
              <label className="block">
                <span>Extra Sensor Type</span>
                <select
                  className="atlas-field"
                  value={draft.optimizer.extraSensorType}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      optimizer: { ...draft.optimizer, extraSensorType: e.target.value as CovSensorType },
                    })
                  }
                >
                  <option value="radar">Radar (9 km nominal)</option>
                  <option value="eo_ir">EO/IR Optical (5 km clear)</option>
                  <option value="acoustic">Acoustic Array (1.5 km NLOS)</option>
                </select>
              </label>
            )}

            <div className="grid grid-cols-2 gap-2 pt-1">
              <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.optimizer.enabled}
                  onChange={(e) => setDraft({ ...draft, optimizer: { ...draft.optimizer, enabled: e.target.checked } })}
                />
                Run Optimizer
              </label>
              <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.includeBuildings}
                  onChange={(e) => setDraft({ ...draft, includeBuildings: e.target.checked })}
                />
                Buildings block LOS
              </label>
              <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.optimizer.allowRooftops}
                  onChange={(e) =>
                    setDraft({ ...draft, optimizer: { ...draft.optimizer, allowRooftops: e.target.checked } })
                  }
                />
                Allow rooftop sites
              </label>
              <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.weather.useEra5Wind}
                  onChange={(e) =>
                    setDraft({ ...draft, weather: { ...draft.weather, useEra5Wind: e.target.checked } })
                  }
                />
                ERA5 ({selectedEnv.weather.surfaceWindMps} m/s)
              </label>
              <label className="flex items-center gap-1.5 text-xs cursor-pointer col-span-2">
                <input
                  type="checkbox"
                  checked={draft.optimizer.optimizeOrientation ?? true}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      optimizer: { ...draft.optimizer, optimizeOrientation: e.target.checked },
                    })
                  }
                />
                Optimize sector azimuth
              </label>
            </div>

            {(draft.jammers?.length ?? 0) > 0 && (
              <div className="flex items-center justify-between gap-2 rounded border border-orange-400/50 bg-orange-500/10 px-2 py-1 text-xs">
                <span>
                  ⚡ <strong>{draft.jammers?.length}</strong> Stand-Off EW Jammer active
                </span>
                <button
                  type="button"
                  className="ux-button sim-action-btn"
                  onClick={() => setDraft({ ...draft, jammers: [] })}
                >
                  Clear EW
                </button>
              </div>
            )}

            {!draft.weather.useEra5Wind && (
              <label className="block">
                <span>Manual Surface Wind (m/s · Acoustic noise)</span>
                <NumericInput
                  min={0}
                  max={35}
                  value={draft.weather.surfaceWindMps}
                  onCommit={(v) => setDraft({ ...draft, weather: { ...draft.weather, surfaceWindMps: v } })}
                />
              </label>
            )}

            <details className="pt-1">
              <summary className="text-xs font-medium cursor-pointer ux-muted">Advanced optimizer tuning</summary>
              <div className="grid grid-cols-2 gap-2 pt-2">
                <label className="block">
                  <span>Min Separation (m)</span>
                  <NumericInput
                    min={0}
                    max={5000}
                    integer
                    value={draft.optimizer.minSeparationM}
                    onCommit={(v) =>
                      setDraft({ ...draft, optimizer: { ...draft.optimizer, minSeparationM: v } })
                    }
                  />
                </label>
                <label className="block">
                  <span>Redundancy Bonus</span>
                  <NumericInput
                    min={0}
                    max={1}
                    value={draft.optimizer.redundancyWeight}
                    onCommit={(v) =>
                      setDraft({ ...draft, optimizer: { ...draft.optimizer, redundancyWeight: v } })
                    }
                  />
                </label>
                <label className="block col-span-2">
                  <span>Ingress Corridor Weight</span>
                  <NumericInput
                    min={1}
                    max={10}
                    value={draft.optimizer.routeWeight ?? 2.5}
                    onCommit={(v) =>
                      setDraft({ ...draft, optimizer: { ...draft.optimizer, routeWeight: v } })
                    }
                  />
                </label>
              </div>
            </details>

            {draft.routes.length > 0 && (
              <details className="pt-1">
                <summary className="text-xs font-medium cursor-pointer ux-muted">
                  Ingress corridors ({draft.routes.length})
                </summary>
                <div className="space-y-1 pt-2">
                  {draft.routes.map((r) => (
                    <div key={r.id} className="sim-wp-row text-xs">
                      <span className="truncate font-medium">{r.label}</span>
                      <span className="ux-muted shrink-0 font-mono text-[11px]">
                        {r.speedMps} m/s · {r.points.length} pts
                      </span>
                      <button
                        type="button"
                        className="sim-wp-remove"
                        aria-label={`Remove ${r.label}`}
                        title="Remove ingress corridor"
                        onClick={() =>
                          setDraft({ ...draft, routes: draft.routes.filter((x) => x.id !== r.id) })
                        }
                      >
                        <XIcon className="size-3" />
                      </button>
                    </div>
                  ))}
                </div>
              </details>
            )}

            {/* Compact 2D Map Overlay Legend */}
            <div className="flex flex-wrap gap-x-3 gap-y-1 pt-2 border-t border-edge text-[11px] ux-muted">
              <span className="inline-flex items-center gap-1">
                <span className="inline-block size-2 rounded-full" style={{ background: SIM_LEGEND_COLORS.radar }} /> Radar
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="inline-block size-2 rounded-full" style={{ background: SIM_LEGEND_COLORS.eo_ir }} /> EO/IR
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="inline-block size-2 rounded-full" style={{ background: SIM_LEGEND_COLORS.acoustic }} /> Acoustic
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="inline-block size-2 rounded-full" style={{ background: SIM_LEGEND_COLORS.protected }} /> Asset
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="inline-block size-2 rounded-full" style={{ background: '#ef4444' }} /> Blind Spot
              </span>
            </div>
          </div>

          {/* Latest Coverage Results & Network Handoff */}
          {activeJob && (
            <div className="map-card space-y-2 text-xs">
              <div className="map-panel-section-head">
                <h3>
                  Latest Study <code>{activeJob.jobId.slice(-6)}</code>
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
              {isJobRunning && <p className="ux-muted">{activeJob.stage}</p>}
              {activeJob.error && <p className="ux-notice">{activeJob.error}</p>}

              {activeJob.status === 'completed' && activeJob.summary?.baseline && (
                <div className="space-y-2">
                  <div className="grid grid-cols-2 gap-1.5">
                    <div className="sim-metric-card">
                      <div className="ux-muted text-[10px] uppercase">Baseline @ {activeJob.summary.baseline.aglM}m</div>
                      <div className="font-bold text-sm">
                        {(activeJob.summary.baseline.coverageFraction * 100).toFixed(1)}%
                      </div>
                      <div className="ux-muted text-[11px]">
                        Blind {activeJob.summary.baseline.blindAreaKm2.toFixed(2)} km² · Warn{' '}
                        {activeJob.summary.baseline.minWarningTimeS ?? '—'}s
                      </div>
                    </div>
                    {activeJob.summary.optimized && (
                      <div className="sim-metric-card sim-metric-card--positive">
                        <div className="ux-muted text-[10px] uppercase">
                          Optimized{' '}
                          {activeJob.summary.comparison?.objectiveGainPct != null
                            ? `(${activeJob.summary.comparison.objectiveGainPct >= 0 ? '+' : ''}${activeJob.summary.comparison.objectiveGainPct.toFixed(1)}%)`
                            : ''}
                        </div>
                        <div className="font-bold text-sm sim-metric-positive">
                          {(activeJob.summary.optimized.coverageFraction * 100).toFixed(1)}%
                        </div>
                        <div className="ux-muted text-[11px]">
                          Blind {activeJob.summary.optimized.blindAreaKm2.toFixed(2)} km² · Warn{' '}
                          {activeJob.summary.optimized.minWarningTimeS ?? '—'}s
                        </div>
                      </div>
                    )}
                  </div>

                  {(activeJob.summary.optimized?.blindCauses ?? activeJob.summary.baseline.blindCauses) && (() => {
                    const bc = (activeJob.summary.optimized?.blindCauses ?? activeJob.summary.baseline.blindCauses)!
                    return (
                      <div className="sim-metric-card text-[11px] ux-muted">
                        <span className="font-semibold text-ink">Blind cause @ {bc.aglM}m:</span>{' '}
                        Buildings <strong>{bc.buildingBlockedKm2.toFixed(2)}</strong> km² · Terrain{' '}
                        <strong>{bc.terrainBlockedKm2.toFixed(2)}</strong> km² · Range{' '}
                        <strong>{bc.outOfRangeOrSectorKm2.toFixed(2)}</strong> km²
                      </div>
                    )
                  })()}

                  {activeJob.summary.baseline.routes.length > 0 && (
                    <div className="sim-metric-card space-y-1 text-[11px]">
                      <div className="font-semibold text-ink">Ingress Warning Time (s)</div>
                      {activeJob.summary.baseline.routes.map((br) => {
                        const orr = activeJob.summary?.optimized?.routes.find((r) => r.routeId === br.routeId)
                        const delta = orr ? orr.warningTimeS - br.warningTimeS : null
                        return (
                          <div key={br.routeId} className="flex items-center justify-between gap-2">
                            <span className="truncate ux-muted">{br.label}</span>
                            <span className="font-mono shrink-0">
                              {br.warningTimeS.toFixed(1)}s
                              {orr ? ` → ${orr.warningTimeS.toFixed(1)}s` : ''}
                              {delta !== null && Math.abs(delta) >= 0.1 ? (
                                <span className={delta > 0 ? ' sim-metric-positive font-semibold' : ' sim-metric-negative'}>
                                  {' '}
                                  ({delta > 0 ? '+' : ''}
                                  {delta.toFixed(1)}s)
                                </span>
                              ) : null}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {showResultOverlay && activeJob.summary.optimized && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="ux-muted">2D Overlay Mode</span>
                      <select
                        className="atlas-field w-auto py-0.5 text-xs"
                        aria-label="Blind-spot overlay mode"
                        value={overlayMode}
                        onChange={(e) => setOverlayMode(e.target.value as 'optimized' | 'baseline' | 'both')}
                      >
                        <option value="optimized">Optimized gaps</option>
                        <option value="baseline">Baseline gaps</option>
                        <option value="both">Both + move arcs</option>
                      </select>
                    </div>
                  )}

                  {activeJob.summary.optimizedSensors.length > 0 && (
                    <button
                      type="button"
                      className="ux-button sim-action-btn w-full justify-center"
                      onClick={handleAdoptOptimizedSites}
                    >
                      Apply Optimized Sites to Map Draft
                    </button>
                  )}

                  <div className="grid grid-cols-2 gap-1.5 pt-1">
                    <button
                      type="button"
                      className="ux-button sim-action-btn justify-center"
                      disabled={stealthBusy}
                      onClick={() => void handleFindStealthPath()}
                    >
                      {stealthBusy ? 'Solving A*…' : 'Stealth Path'}
                    </button>
                    <button
                      type="button"
                      className="ux-button sim-action-btn justify-center"
                      onClick={() => void handleExportNetwork()}
                    >
                      Export Network
                    </button>
                  </div>

                  {stealthRoute && (
                    <div className="sim-metric-card sim-metric-card--accent text-[11px]">
                      <strong>Stealth Corridor ({stealthRoute.aglM}m):</strong>{' '}
                      {(stealthRoute.stealthFraction * 100).toFixed(0)}% unseen ·{' '}
                      <strong>{stealthRoute.warningTimeS}s</strong> warning
                    </div>
                  )}

                  {exportStatus && (
                    <div className="space-y-1.5">
                      <p className="text-[11px] sim-metric-positive font-medium">{exportStatus}</p>
                      {exportedNetwork && onOpenSimPanel && (
                        <div className="grid grid-cols-2 gap-1.5">
                          <button
                            type="button"
                            className="ux-button sim-action-btn justify-center"
                            data-primary="true"
                            onClick={() => handleJumpWithNetwork('salvo')}
                          >
                            Use in Salvo →
                          </button>
                          <button
                            type="button"
                            className="ux-button sim-action-btn justify-center"
                            onClick={() => handleJumpWithNetwork('simulate')}
                          >
                            Use in Simulate →
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Collapsible Recent Coverage Studies */}
          {runs.length > 0 && (
            <div className="map-card">
              <div className="map-panel-section-head">
                <h3>Recent Studies ({runs.length})</h3>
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
                  {runs.slice(0, 6).map((r) => (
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
                        <div className="font-medium truncate">{r.title}</div>
                        <div className="ux-muted text-[10px]">
                          {r.status} · {r.sensorCount} sensors · {r.jobId.slice(-6)}
                        </div>
                      </button>
                      {r.status === 'completed' && (
                        <a className="underline shrink-0" href={buildViewerHref(r)} target="_blank" rel="noreferrer">
                          3D ↗
                        </a>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Sticky Execute Bar */}
          <div className="sim-sticky-footer space-y-2">
            <div className="flex items-center justify-between gap-2 text-[11px] ux-muted">
              <span className="font-mono truncate">
                {draft.sensors.length} sens · {draft.mapLayerAglM}m · {draft.optimizer.enabled ? 'Opt ON' : 'Eval'}
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <label className="inline-flex items-center gap-1 cursor-pointer" title="Automatically open 3D coverage workbench when run starts">
                  <input
                    type="checkbox"
                    checked={autoOpen3D}
                    onChange={(e) => setAutoOpen3D(e.target.checked)}
                  />
                  <span>Auto 3D</span>
                </label>
                <label className="inline-flex items-center gap-1 cursor-pointer" title="Show 2D blind-spot gap overlay on map">
                  <input
                    type="checkbox"
                    checked={showResultOverlay}
                    onChange={(e) => setShowResultOverlay(e.target.checked)}
                  />
                  <span>Gaps</span>
                </label>
              </div>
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
                disabled={!health || submitting || draft.sensors.length === 0}
                onClick={() => void handleRun()}
              >
                <SignalIcon className="size-4" />
                <span>
                  {submitting
                    ? 'Starting…'
                    : autoOpen3D
                      ? 'Run Coverage & 3D'
                      : 'Run Coverage'}
                </span>
                {autoOpen3D && <ExternalLinkIcon className="size-3.5" />}
              </button>

              {activeJob?.status === 'completed' && !isJobRunning && (
                <a
                  className="ux-button sim-action-btn"
                  href={buildViewerHref(activeJob)}
                  target="_blank"
                  rel="noreferrer"
                  title="Re-open latest completed coverage study in 3D"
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
