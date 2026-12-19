import { useEffect, useMemo, useRef, useState } from 'react'
import type { FeatureCollection } from 'geojson'
import { LayoutGridIcon } from '@/components/icons'
import {
  NumericInput,
  SIM_LEGEND_COLORS,
  SimPanelErrorBoundary,
  SimServiceStatus,
  UNIFIED_SIM_HUB_ADDR,
  loadSharedSimEnvironmentId,
  loadSharedWorldContext,
  saveSharedSimEnvironmentId,
  saveSharedWorldContext,
} from './SimPanelShared'
import {
  buildBenchOverlay,
  fetchBenchEnvironments,
  fetchBenchHealth,
  fetchBenchLeaderboard,
  fetchBenchModels,
  runBenchmarkApi,
  runMonteCarloApi,
  startLocalBenchService,
  type BenchEnvironment,
  type BenchHealth,
  type BenchModelsStatus,
  type BenchmarkReport,
  type MonteCarloResult,
} from './benchClient'
import { WorldContextSelector } from './WorldContextSelector'
import {
  DEFAULT_WORLD_CONTEXT_CONFIG,
  mergeWorldContextOverlay,
  type WorldContextConfig,
  type WorldContextPreviewResponse,
} from './worldContextClient'

interface BenchmarksPanelProps {
  pickingPoint: boolean
  onSetPickingPoint: (active: boolean) => void
  onOverlayChange: (overlay: FeatureCollection) => void
  onFitBounds: (bounds: [number, number, number, number]) => void
  onNotice: (message: string) => void
  registerMapClick: (handler: ((point: [number, number]) => void) | null) => void
}

type BenchTab = 'mc' | 'leaderboard'

interface SavedBenchState {
  tab: BenchTab
  interceptAglM: number
  threatSpeedMps: number
  threatHeadingDeg: number
  trials: number
  windSigma: number
  windAddE: number
  windAddN: number
  seedCount: 2 | 4
}

const BENCH_STORAGE_KEY = 'emad:bench-setup:v1'

const DEFAULT_BENCH_STATE: SavedBenchState = {
  tab: 'mc',
  interceptAglM: 550,
  threatSpeedMps: 125,
  threatHeadingDeg: 45,
  trials: 120,
  windSigma: 4.0,
  windAddE: 10,
  windAddN: -3,
  seedCount: 2,
}

function loadSavedBenchState(): SavedBenchState {
  try {
    const raw = window.sessionStorage.getItem(BENCH_STORAGE_KEY)
    if (raw) {
      return { ...DEFAULT_BENCH_STATE, ...(JSON.parse(raw) as Partial<SavedBenchState>) }
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_BENCH_STATE
}

export function BenchmarksPanel(props: BenchmarksPanelProps) {
  return (
    <SimPanelErrorBoundary panelName="Benchmarks & AI">
      <BenchmarksPanelInner {...props} />
    </SimPanelErrorBoundary>
  )
}

function BenchmarksPanelInner({
  pickingPoint,
  onSetPickingPoint,
  onOverlayChange,
  onFitBounds,
  onNotice,
  registerMapClick,
}: BenchmarksPanelProps) {
  const initial = useMemo(() => loadSavedBenchState(), [])
  const [health, setHealth] = useState<BenchHealth | null>(null)
  const [envs, setEnvs] = useState<BenchEnvironment[]>([])
  const [models, setModels] = useState<BenchModelsStatus | null>(null)
  const [leaderboard, setLeaderboard] = useState<BenchmarkReport | null>(null)
  const [activeTab, setActiveTab] = useState<BenchTab>(initial.tab)
  const [envId, setEnvId] = useState('')
  const [point, setPoint] = useState<[number, number] | null>(null)
  const [interceptAglM, setInterceptAglM] = useState(initial.interceptAglM)
  const [threatSpeedMps, setThreatSpeedMps] = useState(initial.threatSpeedMps)
  const [threatHeadingDeg, setThreatHeadingDeg] = useState(initial.threatHeadingDeg)
  const [trials, setTrials] = useState(initial.trials)
  const [windSigma, setWindSigma] = useState(initial.windSigma)
  const [windAddE, setWindAddE] = useState(initial.windAddE)
  const [windAddN, setWindAddN] = useState(initial.windAddN)
  const [seedCount, setSeedCount] = useState<2 | 4>(initial.seedCount)
  const [mcResult, setMcResult] = useState<MonteCarloResult | null>(null)
  const [mcBusy, setMcBusy] = useState(false)
  const [benchBusy, setBenchBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')
  const [worldContext, setWorldContext] = useState<WorldContextConfig>(() =>
    loadSharedWorldContext(DEFAULT_WORLD_CONTEXT_CONFIG),
  )
  const [worldPreview, setWorldPreview] = useState<WorldContextPreviewResponse | null>(null)
  const hasFitted = useRef(false)

  const selectedEnv = useMemo(() => envs.find((e) => e.id === envId) ?? envs[0], [envs, envId])

  const refreshService = async (fitOnFirst = false, allowAutoStart = false) => {
    setLoading(true)
    setError('')
    try {
      const [h, envList, mod, lb] = await Promise.all([
        fetchBenchHealth(),
        fetchBenchEnvironments(),
        fetchBenchModels(),
        fetchBenchLeaderboard().catch(() => null),
      ])
      setHealth(h)
      setEnvs(envList)
      setModels(mod)
      setLeaderboard(lb)
      if (envList.length > 0) {
        const sharedEnvId = loadSharedSimEnvironmentId()
        const chosen = envList.find((e) => e.id === (envId || sharedEnvId)) ?? envList[0]
        setEnvId(chosen.id)
        setPoint((prev) => prev ?? chosen.centerLonLat)
        if (fitOnFirst && !hasFitted.current) {
          hasFitted.current = true
          onFitBounds(chosen.boundsWgs84)
        }
      }
    } catch (e) {
      if (allowAutoStart) {
        setStarting(true)
        const boot = await startLocalBenchService()
        setStarting(false)
        if (boot.ok) {
          await refreshService(fitOnFirst, false)
          return
        }
        setHealth(null)
        setError(boot.error || 'Could not start Benchmark service automatically.')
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
      onSetPickingPoint(false)
      onOverlayChange({ type: 'FeatureCollection', features: [] })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (envId) saveSharedSimEnvironmentId(envId)
  }, [envId])

  useEffect(() => {
    saveSharedWorldContext(worldContext)
  }, [worldContext])

  useEffect(() => {
    try {
      const payload: SavedBenchState = {
        tab: activeTab,
        interceptAglM,
        threatSpeedMps,
        threatHeadingDeg,
        trials,
        windSigma,
        windAddE,
        windAddN,
        seedCount,
      }
      window.sessionStorage.setItem(BENCH_STORAGE_KEY, JSON.stringify(payload))
    } catch {
      // ignore storage errors
    }
  }, [activeTab, interceptAglM, threatSpeedMps, threatHeadingDeg, trials, windSigma, windAddE, windAddN, seedCount])

  useEffect(() => {
    onOverlayChange(mergeWorldContextOverlay(buildBenchOverlay(selectedEnv, point, mcResult), worldPreview))
  }, [selectedEnv, point, mcResult, worldPreview, onOverlayChange])

  useEffect(() => {
    if (!pickingPoint || !selectedEnv) {
      registerMapClick(null)
      return
    }
    registerMapClick(([lng, lat]) => {
      setPoint([Number(lng.toFixed(6)), Number(lat.toFixed(6))])
      onSetPickingPoint(false)
      onNotice(`Monte Carlo intercept point set to ${lat.toFixed(4)}°, ${lng.toFixed(4)}°`)
    })
    return () => registerMapClick(null)
  }, [pickingPoint, selectedEnv, registerMapClick, onSetPickingPoint, onNotice])

  const handleRunMC = async () => {
    if (!selectedEnv || !point) return
    setMcBusy(true)
    setError('')
    try {
      const res = await runMonteCarloApi({
        environmentId: selectedEnv.id,
        lon: point[0],
        lat: point[1],
        interceptAglM,
        threatSpeedMps,
        threatHeadingDeg,
        trials,
        windSigmaMps: windSigma,
        windAddEnuMps: [windAddE, windAddN, 0],
        worldContext,
      })
      setMcResult(res)
      onNotice(
        `Monte Carlo (${res.totalTrajectories.toLocaleString()} trajs in ${res.elapsedS}s): P95 ${res.buildingHits.p95} bldg hits`,
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Monte Carlo ensemble failed.')
    } finally {
      setMcBusy(false)
    }
  }

  const handleRunBenchmark = async () => {
    setBenchBusy(true)
    setError('')
    const seeds = seedCount === 4 ? [1001, 2002, 3003, 4004] : [1001, 2002]
    try {
      const rep = await runBenchmarkApi({
        biomes: envs.slice(0, 3).map((e) => e.id),
        seeds,
        worldContext,
      })
      setLeaderboard(rep)
      onNotice(`Multi-biome AI benchmark completed in ${rep.elapsedS}s.`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Benchmark failed.')
    } finally {
      setBenchBusy(false)
    }
  }

  return (
    <div className="map-drawer-pane">
      {/* 1. Service, Environment & ML Models Status */}
      <div className="map-card">
        <SimServiceStatus
          title="1. Monte Carlo & AI Models"
          readyLabel="Bench Ready"
          versionLabel={health?.engineVersion?.replace('emad-bench-py-', 'v')}
          loading={loading}
          startingService={starting}
          connected={Boolean(health)}
          error={!health ? error : undefined}
          refreshAriaLabel="Reconnect to benchmarks hub"
          onRefresh={() => void refreshService(false)}
          onStartService={async () => {
            setStarting(true)
            const b = await startLocalBenchService()
            setStarting(false)
            if (b.ok) await refreshService(true, false)
            else setError(b.error || 'Start failed')
          }}
          onRetryConnection={() => void refreshService(true, false)}
        />

        {envs.length > 0 && selectedEnv && (
          <div className="space-y-1.5">
            <label className="block">
              <span>Prepared geographic environment</span>
              <select
                className="atlas-field"
                value={selectedEnv.id}
                onChange={(e) => {
                  const next = envs.find((x) => x.id === e.target.value)
                  if (!next) return
                  setEnvId(next.id)
                  setPoint(next.centerLonLat)
                  setMcResult(null)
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
            <div className="grid grid-cols-2 gap-1.5 text-xs">
              <div
                className="sim-metric-card"
                title="Fast ML surrogate approximating 3D shrapnel drift (R² fit and per-query latency)"
              >
                <div className="text-[10px] uppercase ux-muted">Debris Drift Model</div>
                <div className="font-semibold">
                  {models?.debrisSurrogate?.available ? 'Active (<1 ms)' : 'Not trained'}
                </div>
                {models?.debrisSurrogate?.metadata && (
                  <div className="text-[10px] font-mono ux-muted">
                    Fit {models.debrisSurrogate.metadata.valR2DriftE?.toFixed(2) ?? '—'} ·{' '}
                    {models.debrisSurrogate.metadata.inferenceMs ?? '—'} ms
                  </div>
                )}
              </div>
              <div
                className="sim-metric-card"
                title="Reinforcement-learning Weapon-Target Allocation policy trained across multi-biome raids"
              >
                <div className="text-[10px] uppercase ux-muted">AI Allocation Policy</div>
                <div className="font-semibold">
                  {models?.aiWtaPolicy?.available ? 'Trained (Live)' : 'Not trained'}
                </div>
                {models?.aiWtaPolicy?.metadata?.validation?.ai_policy && (
                  <div className="text-[10px] font-mono ux-muted">
                    Score {models.aiWtaPolicy.metadata.validation.ai_policy.meanScore} pts
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 2. Collapsible Real-World Data Bridge */}
      {selectedEnv && (
        <WorldContextSelector
          sectionNumber="2."
          environmentId={selectedEnv.id}
          boundsWgs84={selectedEnv.boundsWgs84}
          value={worldContext}
          onChange={setWorldContext}
          onPreviewChange={setWorldPreview}
          onNotice={onNotice}
          collapsible
        />
      )}

      {/* Workflow Sub-Tabs: Monte Carlo vs AI Leaderboard */}
      {selectedEnv && (
        <>
          <div className="map-subtabs" role="tablist" aria-label="Benchmark workflow mode">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'mc'}
              onClick={() => setActiveTab('mc')}
            >
              Monte Carlo Risk
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'leaderboard'}
              onClick={() => {
                setActiveTab('leaderboard')
                onSetPickingPoint(false)
              }}
            >
              AI Leaderboard
            </button>
          </div>

          {activeTab === 'mc' ? (
            <div className="map-card">
              <div className="map-panel-section-head">
                <h3>3. Monte Carlo Debris Risk</h3>
                <button
                  type="button"
                  className="ux-button sim-action-btn"
                  onClick={() => onFitBounds(selectedEnv.boundsWgs84)}
                >
                  Fit
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  className="ux-button sim-place-btn flex-1"
                  aria-pressed={pickingPoint}
                  data-primary={pickingPoint || undefined}
                  onClick={() => onSetPickingPoint(!pickingPoint)}
                >
                  <i className="sim-place-dot" style={{ background: SIM_LEGEND_COLORS.threat }} aria-hidden="true" />
                  <span>{pickingPoint ? 'Click Map for Point…' : 'Pick Intercept Point'}</span>
                </button>
                {point && (
                  <span className="font-mono text-[11px] ux-muted shrink-0">
                    {point[1].toFixed(3)}°, {point[0].toFixed(3)}°
                  </span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span>Intercept AGL (m)</span>
                  <NumericInput min={20} max={10000} integer value={interceptAglM} onCommit={setInterceptAglM} />
                </label>
                <label className="block">
                  <span>Threat Speed (m/s)</span>
                  <NumericInput min={30} max={900} value={threatSpeedMps} onCommit={setThreatSpeedMps} />
                </label>
                <label className="block">
                  <span>Heading (°)</span>
                  <NumericInput min={0} max={359} integer value={threatHeadingDeg} onCommit={setThreatHeadingDeg} />
                </label>
                <label className="block">
                  <span>Ensemble Trials (N)</span>
                  <NumericInput min={20} max={300} integer value={trials} onCommit={setTrials} />
                </label>
                <label className="block" title="Standard deviation of wind speed uncertainty across Monte Carlo runs">
                  <span>Wind σ (m/s)</span>
                  <NumericInput min={0.5} max={15} value={windSigma} onCommit={setWindSigma} />
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  <label className="block">
                    <span>+East</span>
                    <NumericInput min={-40} max={40} value={windAddE} onCommit={setWindAddE} />
                  </label>
                  <label className="block">
                    <span>+North</span>
                    <NumericInput min={-40} max={40} value={windAddN} onCommit={setWindAddN} />
                  </label>
                </div>
              </div>

              {mcResult && (
                <div className="space-y-1.5 pt-2 border-t border-edge text-xs">
                  <div className="font-mono text-[11px]">
                    <strong>{mcResult.totalTrajectories.toLocaleString()}</strong> trajectories in {mcResult.elapsedS}s · Drift{' '}
                    <strong>{mcResult.meanDriftM}m</strong>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px]">
                    <div className="sim-metric-card">
                      <div className="ux-muted text-[10px]">Bldg Hits (Mean / P95)</div>
                      <strong>
                        {mcResult.buildingHits.mean} / {mcResult.buildingHits.p95}
                      </strong>
                    </div>
                    <div className="sim-metric-card">
                      <div className="ux-muted text-[10px]">WorldPop (Mean / P95)</div>
                      <strong>
                        ~{mcResult.populationExposed.mean} / ~{mcResult.populationExposed.p95}
                      </strong>
                    </div>
                  </div>
                  <div className="text-[11px] ux-muted">
                    Risk footprint: ≥5% <strong>{mcResult.riskArea5PctKm2} km²</strong> · ≥20%{' '}
                    <strong>{mcResult.riskArea20PctKm2} km²</strong> · Peak P(hit){' '}
                    <strong>{Math.round(mcResult.maxCellHitProbability * 100)}%</strong>
                    {mcResult.windSigmaUsedMps != null ? ` · σ=${mcResult.windSigmaUsedMps} m/s` : ''}
                  </div>
                  {mcResult.airspaceDeconfliction && (
                    <div className="text-[11px]">
                      Air/Sea Deconfliction:{' '}
                      <strong
                        className={
                          mcResult.airspaceDeconfliction.warningLevel === 'HOLD_FIRE'
                            ? 'sim-metric-negative'
                            : mcResult.airspaceDeconfliction.warningLevel === 'ADVISORY'
                              ? 'sim-metric-warn'
                              : 'sim-metric-positive'
                        }
                      >
                        {mcResult.airspaceDeconfliction.warningLevel}
                      </strong>
                      {mcResult.airspaceDeconfliction.closestCallsign
                        ? ` (${mcResult.airspaceDeconfliction.closestCallsign}${mcResult.airspaceDeconfliction.inReceptionGap ? ' · GAP' : ''})`
                        : ''}
                    </div>
                  )}
                  {mcResult.compoundRoadHazards && mcResult.compoundRoadHazards.hazardBlockedRoadKm > 0 && (
                    <div className="text-[11px] sim-metric-warn">
                      Compound Road Impact:{' '}
                      <strong>{mcResult.compoundRoadHazards.hazardBlockedRoadKm.toFixed(2)} km</strong> hazard-closed ·
                      detour +{Math.round(mcResult.compoundRoadHazards.compoundDetourDelayS)}s
                    </div>
                  )}
                  {mcResult.surrogatePreview && (
                    <div className="sim-metric-card sim-metric-card--accent text-[11px]">
                      <strong>Debris Model ({mcResult.surrogatePreview.inferenceMs} ms):</strong> Drift{' '}
                      {mcResult.surrogatePreview.driftDistanceM}m · Risk{' '}
                      {Math.round(mcResult.surrogatePreview.riskScore * 100)}% · Urban{' '}
                      {Math.round(mcResult.surrogatePreview.urbanExposureFraction * 100)}%
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="map-card">
              <div className="map-panel-section-head">
                <h3>3. Multi-Biome AI Leaderboard</h3>
                <div className="flex items-center gap-1">
                  {([2, 4] as const).map((n) => (
                    <button
                      key={n}
                      type="button"
                      className="ux-button sim-action-btn"
                      data-primary={seedCount === n || undefined}
                      aria-pressed={seedCount === n}
                      onClick={() => setSeedCount(n)}
                    >
                      {n} seeds
                    </button>
                  ))}
                </div>
              </div>
              {leaderboard && Array.isArray(leaderboard.leaderboard) && leaderboard.leaderboard.length > 0 ? (
                <div className="space-y-1.5 text-xs">
                  <p className="ux-muted text-[11px]">
                    Biomes: {(leaderboard.biomes ?? []).join(', ')} · {(leaderboard.seeds ?? []).length} seeds ·{' '}
                    {leaderboard.elapsedS}s
                  </p>
                  <div className="space-y-1 font-mono text-[11px]">
                    {leaderboard.leaderboard.map((row, idx) => (
                      <div
                        key={row.policy}
                        className={`sim-metric-card space-y-0.5 ${idx === 0 ? 'sim-metric-card--positive' : ''}`}
                      >
                        <div className="flex items-center justify-between">
                          <strong>
                            #{idx + 1} {row.policy.replace('_', ' ')}
                          </strong>
                          <strong className={idx === 0 ? 'sim-metric-positive' : ''}>{row.meanCompositeScore} pts</strong>
                        </div>
                        <div className="ux-muted text-[10px]">
                          Kill {row.meanDefenseSuccessPct}% · {row.meanLeakers} leak · ${row.meanCostKUsd}k ·{' '}
                          {row.meanDecoyWaste} decoy · {row.totalAirspaceViolations} air viol
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="ux-muted text-xs">
                  No saved benchmark scorecard yet. Click <strong>Re-Run Suite</strong> below to benchmark Greedy vs WTA
                  vs AI Policy.
                </p>
              )}
            </div>
          )}

          {/* Sticky Execute Bar */}
          <div className="sim-sticky-footer space-y-2">
            {health && error && (
              <p className="ux-notice text-xs" role="alert">
                {error}
              </p>
            )}
            {activeTab === 'mc' ? (
              <>
                <div className="flex items-center justify-between gap-2 text-[11px] ux-muted font-mono">
                  <span className="truncate">
                    {trials} trials · {interceptAglM}m · hdg {threatHeadingDeg}° · σ{windSigma}
                  </span>
                </div>
                <button
                  type="button"
                  className="ux-button w-full justify-center"
                  data-primary="true"
                  disabled={!health || mcBusy || !point}
                  onClick={() => void handleRunMC()}
                >
                  <LayoutGridIcon className="size-4" />
                  <span>{mcBusy ? 'Integrating Ensemble…' : 'Compute 2D Risk Contours'}</span>
                </button>
              </>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2 text-[11px] ux-muted font-mono">
                  <span className="truncate">
                    {Math.min(3, envs.length)} {Math.min(3, envs.length) === 1 ? 'biome' : 'biomes'} · {seedCount} seeds · Greedy / WTA / AI
                  </span>
                </div>
                <button
                  type="button"
                  className="ux-button w-full justify-center"
                  data-primary="true"
                  disabled={!health || benchBusy}
                  onClick={() => void handleRunBenchmark()}
                >
                  <LayoutGridIcon className="size-4" />
                  <span>{benchBusy ? 'Running Benchmark Suite…' : 'Re-Run AI Benchmark Suite'}</span>
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  )
}
