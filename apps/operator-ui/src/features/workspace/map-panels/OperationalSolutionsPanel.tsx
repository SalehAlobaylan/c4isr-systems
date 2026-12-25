import { useEffect, useState } from 'react'
import type { FeatureCollection } from 'geojson'
import {
  ActivityIcon,
  AlertTriangleIcon,
  BoxIcon,
  LayersIcon,
  MenuIcon,
  PlayIcon,
  RadarIcon,
  SignalIcon,
  TargetIcon,
} from '@/components/icons'
import type { Resource } from '@/lib/workspaceContext'
import { SimPanelErrorBoundary } from './SimPanelShared'
import {
  operationalClient,
  type AISWatchbox,
  type OperationalAlert,
  type OperationalSolutionKind,
  type OperationalSolutionRun,
  type OperationalSummary,
  type RoadVerdictRecord,
} from './operationalClient'
import { DesertMobilityTab } from './operational/DesertMobilityTab'
import { GnssEwTab } from './operational/GnssEwTab'
import { MaritimeMdaTab } from './operational/MaritimeMdaTab'
import { OilSlickTab } from './operational/OilSlickTab'
import { OpsTriageOverlay } from './operational/OpsTriageOverlay'
import { RoadTriageTab } from './operational/RoadTriageTab'

interface OperationalSolutionsPanelProps {
  resource?: Resource
  viewportBounds?: [number, number, number, number]
  activeOverlays: Partial<Record<OperationalSolutionKind, FeatureCollection>>
  opsPickActive?: boolean
  opsPickedPoint?: [number, number] | null
  onToggleOpsPick?: (active: boolean) => void
  onClearPickedPoint?: () => void
  onOverlayChange: (
    kind: OperationalSolutionKind,
    fc: FeatureCollection | null,
    bounds?: [number, number, number, number],
  ) => void
  onFocusPoint: (lng: number, lat: number) => void
  onOpenWorldContextSim: () => void
}

const SOLUTION_TABS: ReadonlyArray<{
  id: OperationalSolutionKind
  label: string
  runLabel: string
  busyLabel: string
}> = [
  { id: 'road_triage', label: 'Roads', runLabel: 'Run Road Triage', busyLabel: 'Running Road Triage…' },
  { id: 'maritime_mda', label: 'Maritime', runLabel: 'Run Maritime MDA', busyLabel: 'Running SAR+AIS…' },
  { id: 'oil_slick', label: 'Oil Slick', runLabel: 'Run Drift Warning', busyLabel: 'Projecting Drift…' },
  { id: 'desert_mobility', label: 'Desert', runLabel: 'Run Desert Mobility', busyLabel: 'Running NISAR CCD…' },
  { id: 'gnss_ew', label: 'GNSS EW', runLabel: 'Run GNSS Fusion', busyLabel: 'Fusing GNSS…' },
]

function parseBounds(summary?: Record<string, unknown>): [number, number, number, number] | undefined {
  const raw = summary?.bounds
  if (Array.isArray(raw) && raw.length === 4 && raw.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return raw as [number, number, number, number]
  }
  return undefined
}

function downloadGeoJSON(filename: string, fc: FeatureCollection) {
  const blob = new Blob([JSON.stringify(fc, null, 2)], { type: 'application/geo+json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function OperationalSolutionsPanelInner({
  resource,
  viewportBounds,
  activeOverlays,
  opsPickActive = false,
  opsPickedPoint,
  onToggleOpsPick,
  onClearPickedPoint,
  onOverlayChange,
  onFocusPoint,
  onOpenWorldContextSim,
}: OperationalSolutionsPanelProps) {
  const [tab, setTab] = useState<OperationalSolutionKind>('road_triage')
  const [triageView, setTriageView] = useState<'none' | 'alerts' | 'tip_cue'>('none')
  const [menuOpen, setMenuOpen] = useState(false)
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null)

  const [summary, setSummary] = useState<OperationalSummary | null>(null)
  const [runs, setRuns] = useState<Partial<Record<OperationalSolutionKind, OperationalSolutionRun>>>({})
  const [runHistory, setRunHistory] = useState<OperationalSolutionRun[]>([])
  const [watchboxes, setWatchboxes] = useState<AISWatchbox[]>([])
  const [alertsList, setAlertsList] = useState<OperationalAlert[]>([])
  const [tipCues, setTipCues] = useState<Array<Record<string, unknown>>>([])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [statusNote, setStatusNote] = useState('')

  // Solution 1: Roads
  const [roadCorridor, setRoadCorridor] = useState('riyadh')

  // Solution 2: Maritime & Watchboxes
  const [maritimeCorridor, setMaritimeCorridor] = useState('jubail')
  const [simulateAisGap, setSimulateAisGap] = useState(false)
  const [swathSchedule, setSwathSchedule] = useState<{ watchboxName: string; passes: Array<Record<string, unknown>> } | null>(null)

  // Solution 3: Oil Slick
  const [slickCorridor, setSlickCorridor] = useState('jubail')
  const [slickLatInput, setSlickLatInput] = useState('')
  const [slickLonInput, setSlickLonInput] = useState('')
  const [slickWindOverride, setSlickWindOverride] = useState('')
  const [slickWindDirOverride, setSlickWindDirOverride] = useState('')
  const [slickFaiOverride, setSlickFaiOverride] = useState('')

  // Solution 4: Desert Mobility
  const [desertCorridor, setDesertCorridor] = useState('nafud_qassim')
  const [desertDustKm, setDesertDustKm] = useState('')
  const [desertWetMult, setDesertWetMult] = useState('1.0')

  // Solution 5: GNSS EW
  const [gnssWindowMinutes, setGnssWindowMinutes] = useState(15)
  const [gnssHistoryCells, setGnssHistoryCells] = useState<Array<Record<string, unknown>>>([])

  useEffect(() => {
    if (opsPickedPoint) {
      setSlickLonInput(opsPickedPoint[0].toFixed(5))
      setSlickLatInput(opsPickedPoint[1].toFixed(5))
      setStatusNote(`Picked slick origin: ${opsPickedPoint[1].toFixed(4)}°, ${opsPickedPoint[0].toFixed(4)}°.`)
      onClearPickedPoint?.()
    }
  }, [opsPickedPoint, onClearPickedPoint])

  const refreshSummary = async () => {
    try {
      const [sum, wbs, hist] = await Promise.all([
        operationalClient.summary(resource),
        operationalClient.listWatchboxes(resource),
        operationalClient.listRuns(resource, undefined, 20),
      ])
      setSummary(sum)
      setWatchboxes(wbs.items)
      setRunHistory(hist.items ?? [])
      if (sum.latestRuns) {
        setRuns((prev) => ({ ...sum.latestRuns, ...prev }))
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load operational summary.')
    }
  }

  const refreshAlerts = async () => {
    try {
      const res = await operationalClient.alerts(resource)
      setAlertsList(res.items ?? [])
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load operational alerts.')
    }
  }

  useEffect(() => {
    void refreshSummary()
  }, [resource?.workspaceId, resource?.environmentId, resource?.partition])

  useEffect(() => {
    if (triageView === 'alerts') void refreshAlerts()
  }, [triageView])

  const handleFocusItem = (id: string, lng: number, lat: number) => {
    setSelectedItemId(id)
    onFocusPoint(lng, lat)
  }

  const handleSeedGeofences = async () => {
    setMenuOpen(false)
    setBusy('seed')
    setError('')
    try {
      const res = await operationalClient.seedGeofences(resource)
      setStatusNote(`Protection geofences ready (${res.total} zones).`)
      await refreshSummary()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to seed protection geofences.')
    } finally {
      setBusy('')
    }
  }

  const handleTipAndCue = async () => {
    setBusy('tip')
    setError('')
    try {
      const res = await operationalClient.runTipAndCue(resource)
      setTipCues(res.cues ?? [])
      setTriageView('tip_cue')
      setStatusNote(`Evaluated ${res.cues?.length ?? 0} Tip-and-Cue playbooks.`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Tip-and-Cue evaluation failed.')
    } finally {
      setBusy('')
    }
  }

  const applyRun = (run: OperationalSolutionRun, fitMap = true) => {
    setRuns((prev) => ({ ...prev, [run.solutionKind]: run }))
    onOverlayChange(run.solutionKind, run.geojson, fitMap ? parseBounds(run.summary) : undefined)
    setStatusNote(
      `${run.corridor} updated · ${run.alertsEmitted} alert footprint${run.alertsEmitted === 1 ? '' : 's'} evaluated.`,
    )
    void refreshSummary()
    if (triageView === 'alerts') void refreshAlerts()
  }

  const handleRestoreAllOverlays = () => {
    setMenuOpen(false)
    let restored = 0
    for (const item of SOLUTION_TABS) {
      const r = runs[item.id]
      if (r?.geojson?.features?.length) {
        onOverlayChange(item.id, r.geojson)
        restored++
      }
    }
    setStatusNote(
      restored > 0
        ? `Restored ${restored} operational overlay${restored === 1 ? '' : 's'} on map.`
        : 'No persisted runs available yet — run a solution first.',
    )
  }

  const runCurrentSolution = async (overrides?: {
    targetTab?: OperationalSolutionKind
    corridor?: string
    windSpeedMps?: number
    windFromDeg?: number
    faiAlgalScore?: number
    clearWind?: boolean
  }) => {
    const activeTab = overrides?.targetTab ?? tab
    setBusy(activeTab)
    setError('')
    try {
      if (activeTab === 'road_triage') {
        applyRun(await operationalClient.runRoadTriage(resource, overrides?.corridor ?? roadCorridor))
      } else if (activeTab === 'maritime_mda') {
        applyRun(
          await operationalClient.runMaritimeMDA(resource, {
            corridor: overrides?.corridor ?? maritimeCorridor,
            simulateAisGap,
          }),
        )
      } else if (activeTab === 'oil_slick') {
        const latNum = slickLatInput.trim() !== '' ? Number(slickLatInput) : undefined
        const lonNum = slickLonInput.trim() !== '' ? Number(slickLonInput) : undefined
        const windNum = overrides?.clearWind
          ? undefined
          : overrides?.windSpeedMps !== undefined
            ? overrides.windSpeedMps
            : slickWindOverride.trim() !== ''
              ? Number(slickWindOverride)
              : undefined
        const windDirNum = overrides?.clearWind
          ? undefined
          : overrides?.windFromDeg !== undefined
            ? overrides.windFromDeg
            : slickWindDirOverride.trim() !== ''
              ? Number(slickWindDirOverride)
              : undefined
        const faiNum = overrides?.clearWind
          ? undefined
          : overrides?.faiAlgalScore !== undefined
            ? overrides.faiAlgalScore
            : slickFaiOverride.trim() !== ''
              ? Number(slickFaiOverride)
              : undefined
        applyRun(
          await operationalClient.runOilSlick(resource, {
            corridor: overrides?.corridor ?? slickCorridor,
            slickLat: latNum !== undefined && Number.isFinite(latNum) ? latNum : undefined,
            slickLon: lonNum !== undefined && Number.isFinite(lonNum) ? lonNum : undefined,
            windSpeedMps: windNum !== undefined && Number.isFinite(windNum) ? windNum : undefined,
            windFromDeg: windDirNum !== undefined && Number.isFinite(windDirNum) ? windDirNum : undefined,
            faiAlgalScore: faiNum !== undefined && Number.isFinite(faiNum) ? faiNum : undefined,
          }),
        )
      } else if (activeTab === 'desert_mobility') {
        const dustNum = desertDustKm.trim() !== '' ? Number(desertDustKm) : undefined
        const wetNum = desertWetMult.trim() !== '' ? Number(desertWetMult) : undefined
        applyRun(
          await operationalClient.runDesertMobility(resource, {
            corridor: overrides?.corridor ?? desertCorridor,
            dustVisibilityKm: dustNum !== undefined && Number.isFinite(dustNum) ? dustNum : undefined,
            wetnessMultiplier: wetNum !== undefined && Number.isFinite(wetNum) ? wetNum : undefined,
          }),
        )
      } else if (activeTab === 'gnss_ew') {
        applyRun(await operationalClient.runGNSSEW(resource, gnssWindowMinutes))
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Operational analysis failed.')
    } finally {
      setBusy('')
    }
  }

  const handleRecordVerdict = async (segmentId: string, verdict: RoadVerdictRecord['verdict']) => {
    setBusy(`verdict:${segmentId}`)
    setError('')
    try {
      const corridor = runs.road_triage?.corridor || roadCorridor
      const saved = await operationalClient.recordRoadVerdict(resource, {
        corridor,
        segmentId,
        verdict,
      })
      const cur = runs.road_triage
      if (cur && Array.isArray(cur.details?.segments)) {
        const nextSegments = (cur.details!.segments as Array<Record<string, unknown>>).map((s) =>
          String(s.segmentId) === segmentId
            ? { ...s, fieldInspectorVerdict: saved.verdict, fieldInspectorAt: saved.recordedAt }
            : s,
        )
        const nextFc: FeatureCollection = {
          type: 'FeatureCollection',
          features: (cur.geojson?.features ?? []).map((f) =>
            String(f.id) === segmentId
              ? { ...f, properties: { ...(f.properties ?? {}), fieldInspectorVerdict: saved.verdict } }
              : f,
          ),
        }
        setRuns((prev) => ({
          ...prev,
          road_triage: { ...cur, geojson: nextFc, details: { ...cur.details, segments: nextSegments } },
        }))
        onOverlayChange('road_triage', nextFc)
      }
      setStatusNote(`Field verdict updated for segment.`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to record field verdict.')
    } finally {
      setBusy('')
    }
  }

  const handleCreateWatchbox = async (input: { name: string; bounds: string; mode: AISWatchbox['mode'] }) => {
    const parts = input.bounds.split(',').map((s) => Number(s.trim()))
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      setError('Enter 4 valid numbers: west, south, east, north.')
      return false
    }
    setBusy('create-wb')
    setError('')
    try {
      const wb = await operationalClient.createWatchbox(resource, {
        name: input.name.trim() || `Custom Watchbox ${new Date().toISOString().slice(11, 16)}Z`,
        mode: input.mode,
        retentionDays: 7,
        bounds: parts as [number, number, number, number],
      })
      setStatusNote(`Created watchbox "${wb.name}".`)
      await refreshSummary()
      return true
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create watchbox.')
      return false
    } finally {
      setBusy('')
    }
  }

  const handleExecuteCue = async (cue: Record<string, unknown>) => {
    const pb = String(cue.playbook || '').toLowerCase()
    setTriageView('none')
    if (pb.includes('flood') || pb.includes('road')) {
      setTab('road_triage')
      setRoadCorridor('riyadh')
      await runCurrentSolution({ targetTab: 'road_triage', corridor: 'riyadh' })
    } else if (pb.includes('ais') || pb.includes('maritime') || pb.includes('dark')) {
      setTab('maritime_mda')
      setMaritimeCorridor('jubail')
      await runCurrentSolution({ targetTab: 'maritime_mda', corridor: 'jubail' })
    } else if (pb.includes('slick') || pb.includes('oil')) {
      setTab('oil_slick')
      setSlickCorridor('jubail')
      await runCurrentSolution({ targetTab: 'oil_slick', corridor: 'jubail' })
    } else {
      setTab('desert_mobility')
      setDesertCorridor('nafud_qassim')
      await runCurrentSolution({ targetTab: 'desert_mobility', corridor: 'nafud_qassim' })
    }
  }

  const currentRun = runs[tab]
  const activeTabMeta = SOLUTION_TABS.find((t) => t.id === tab) ?? SOLUTION_TABS[0]
  const overlayVisible = Boolean(activeOverlays[tab]?.features?.length)
  const tabHistory = runHistory.filter((r) => r.solutionKind === tab)
  const activeAlertCount = summary?.activeAlertCount ?? 0

  return (
    <div className="map-drawer-pane ops-drawer-pane">
      {/* Compact 38px Readiness & Triage Bar */}
      <div className="ops-status-bar">
        <div className="ops-status-left">
          <span className="ops-ready-dot" data-ready={summary?.runnerReady ? 'true' : undefined} />
          <span className="ops-zones-label">
            {summary ? `${summary.protectionGeofenceCount} zones` : 'Loading…'}
          </span>
        </div>

        <div className="ops-status-actions">
          <button
            type="button"
            className="ops-pill-btn"
            data-alert={activeAlertCount > 0 || undefined}
            aria-pressed={triageView === 'alerts'}
            onClick={() => setTriageView((v) => (v === 'alerts' ? 'none' : 'alerts'))}
          >
            <AlertTriangleIcon className="size-3 shrink-0" />
            <span>{activeAlertCount}</span>
          </button>

          <button
            type="button"
            className="ops-pill-btn"
            aria-pressed={triageView === 'tip_cue'}
            disabled={busy === 'tip'}
            onClick={() => {
              if (triageView === 'tip_cue') {
                setTriageView('none')
              } else if (tipCues.length > 0) {
                setTriageView('tip_cue')
              } else {
                void handleTipAndCue()
              }
            }}
          >
            <RadarIcon className="size-3 shrink-0" />
            <span>{busy === 'tip' ? '…' : tipCues.length > 0 ? `Cues (${tipCues.length})` : 'Tip-Cue'}</span>
          </button>

          <div className="ops-overflow-wrap">
            <button
              type="button"
              className="ops-pill-btn ops-icon-only"
              aria-label="Operational utilities"
              aria-expanded={menuOpen}
              title="Geofences, overlays & 3D WorldContext"
              onClick={() => setMenuOpen((v) => !v)}
            >
              <MenuIcon className="size-3.5" />
            </button>
            {menuOpen && (
              <div className="ops-overflow-menu" role="menu">
                <button type="button" role="menuitem" onClick={handleRestoreAllOverlays}>
                  <LayersIcon className="size-3.5 shrink-0" />
                  <span>Restore all overlays</span>
                </button>
                <button type="button" role="menuitem" disabled={busy !== ''} onClick={() => void handleSeedGeofences()}>
                  <TargetIcon className="size-3.5 shrink-0" />
                  <span>{busy === 'seed' ? 'Seeding…' : 'Seed protection geofences'}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false)
                    onOpenWorldContextSim()
                  }}
                >
                  <BoxIcon className="size-3.5 shrink-0" />
                  <span>Open 3D WorldContext</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Inline Status / Error Banner */}
      {error && (
        <div role="alert" className="ops-banner" data-tone="critical">
          {error}
        </div>
      )}
      {!error && statusNote && (
        <div role="status" className="ops-banner" data-tone="info">
          {statusNote}
        </div>
      )}

      {/* Focused Alerts / Tip-and-Cue Sub-View OR 5-Solution Workbench */}
      {triageView !== 'none' ? (
        <OpsTriageOverlay
          mode={triageView}
          alerts={alertsList}
          tipCues={tipCues}
          busy={busy}
          onBack={() => setTriageView('none')}
          onRefreshAlerts={() => void refreshAlerts()}
          onRunTipAndCue={() => void handleTipAndCue()}
          onFocusPoint={(lng, lat) => onFocusPoint(lng, lat)}
          onAcknowledgeAlert={async (alertId) => {
            setBusy(`ack:${alertId}`)
            try {
              await operationalClient.acknowledgeAlert(resource, alertId)
              await Promise.all([refreshAlerts(), refreshSummary()])
            } catch (e) {
              setError(e instanceof Error ? e.message : 'Acknowledge failed.')
            } finally {
              setBusy('')
            }
          }}
          onResolveAlert={async (alertId) => {
            setBusy(`res:${alertId}`)
            try {
              await operationalClient.resolveAlert(resource, alertId)
              await Promise.all([refreshAlerts(), refreshSummary()])
            } catch (e) {
              setError(e instanceof Error ? e.message : 'Resolve failed.')
            } finally {
              setBusy('')
            }
          }}
          onExecuteCue={(c) => void handleExecuteCue(c)}
        />
      ) : (
        <>
          {/* Non-truncating 5-Solution Pill Switcher with Active-Overlay Indicators */}
          <div className="ops-solution-strip" role="tablist" aria-label="Operational solutions">
            {SOLUTION_TABS.map((item) => {
              const hasOverlay = Boolean(activeOverlays[item.id]?.features?.length)
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  className="ops-solution-pill"
                  aria-selected={tab === item.id}
                  onClick={() => {
                    setTab(item.id)
                    setSelectedItemId(null)
                    if (opsPickActive) onToggleOpsPick?.(false)
                  }}
                >
                  <span>{item.label}</span>
                  {hasOverlay && <span className="ops-overlay-dot" title="Map overlay active" />}
                </button>
              )
            })}
          </div>

          {/* Active Solution Body */}
          <div className="ops-content-card">
            {tab === 'road_triage' && (
              <RoadTriageTab
                corridor={roadCorridor}
                onCorridorChange={setRoadCorridor}
                currentRun={currentRun}
                tabHistory={tabHistory}
                busy={busy}
                selectedItemId={selectedItemId}
                onSelectRun={(r) => applyRun(r, true)}
                onFocusItem={handleFocusItem}
                onRecordVerdict={(sid, v) => void handleRecordVerdict(sid, v)}
              />
            )}

            {tab === 'maritime_mda' && (
              <MaritimeMdaTab
                corridor={maritimeCorridor}
                onCorridorChange={setMaritimeCorridor}
                simulateAisGap={simulateAisGap}
                onSimulateAisGapChange={setSimulateAisGap}
                currentRun={currentRun}
                tabHistory={tabHistory}
                watchboxes={watchboxes}
                viewportBounds={viewportBounds}
                busy={busy}
                selectedItemId={selectedItemId}
                swathSchedule={swathSchedule}
                onSelectRun={(r) => applyRun(r, true)}
                onFocusItem={handleFocusItem}
                onCreateWatchbox={handleCreateWatchbox}
                onArmSwathBurst={async (wb) => {
                  setBusy(`arm:${wb.id}`)
                  try {
                    const res = await operationalClient.armSwathBurst(resource, wb.id)
                    setSwathSchedule({ watchboxName: wb.name, passes: res.passes ?? [] })
                    setStatusNote(`Armed ${wb.name} to Swath Burst (${res.passes?.length ?? 0} passes).`)
                    await refreshSummary()
                  } catch (e) {
                    setError(e instanceof Error ? e.message : 'Swath arming failed.')
                  } finally {
                    setBusy('')
                  }
                }}
                onToggleWatchboxMode={async (wb) => {
                  const nextMode = wb.mode === 'swath_burst_raw' ? 'keyframe_60s' : 'swath_burst_raw'
                  setBusy(`mode:${wb.id}`)
                  try {
                    await operationalClient.setWatchboxMode(resource, wb.id, nextMode)
                    setStatusNote(`Switched ${wb.name} to ${nextMode === 'swath_burst_raw' ? 'Swath Burst' : 'Keyframe 60s'}.`)
                    await refreshSummary()
                  } catch (e) {
                    setError(e instanceof Error ? e.message : 'Mode switch failed.')
                  } finally {
                    setBusy('')
                  }
                }}
                onLogHeartbeat={async (wb) => {
                  setBusy(`cov:${wb.id}`)
                  try {
                    const now = new Date()
                    await operationalClient.recordCoverageWindow(resource, wb.id, {
                      mode: wb.mode,
                      connectedFrom: new Date(now.getTime() - 25 * 60_000).toISOString(),
                      connectedTo: new Date(now.getTime() + 15 * 60_000).toISOString(),
                      frameCount: 1420,
                      disconnectReason: '',
                    })
                    setStatusNote(`Logged clean AIS heartbeat lease for ${wb.name}.`)
                    await refreshSummary()
                  } catch (e) {
                    setError(e instanceof Error ? e.message : 'Failed to log heartbeat.')
                  } finally {
                    setBusy('')
                  }
                }}
              />
            )}

            {tab === 'oil_slick' && (
              <OilSlickTab
                corridor={slickCorridor}
                onCorridorChange={setSlickCorridor}
                latInput={slickLatInput}
                lonInput={slickLonInput}
                windOverride={slickWindOverride}
                windDirOverride={slickWindDirOverride}
                faiOverride={slickFaiOverride}
                onLatChange={setSlickLatInput}
                onLonChange={setSlickLonInput}
                onWindChange={setSlickWindOverride}
                onWindDirChange={setSlickWindDirOverride}
                onFaiChange={setSlickFaiOverride}
                opsPickActive={opsPickActive}
                onToggleOpsPick={onToggleOpsPick}
                currentRun={currentRun}
                tabHistory={tabHistory}
                busy={busy}
                selectedItemId={selectedItemId}
                onSelectRun={(r) => applyRun(r, true)}
                onFocusItem={handleFocusItem}
                onQuickGateRun={(opts) => {
                  if (opts.clearWind) {
                    setSlickWindOverride('')
                    setSlickWindDirOverride('')
                    setSlickFaiOverride('')
                  } else {
                    if (opts.windSpeedMps !== undefined) setSlickWindOverride(String(opts.windSpeedMps))
                    setSlickFaiOverride(opts.faiAlgalScore !== undefined ? String(opts.faiAlgalScore) : '')
                  }
                  void runCurrentSolution(opts)
                }}
              />
            )}

            {tab === 'desert_mobility' && (
              <DesertMobilityTab
                corridor={desertCorridor}
                onCorridorChange={setDesertCorridor}
                dustKm={desertDustKm}
                wetMult={desertWetMult}
                onDustChange={setDesertDustKm}
                onWetMultChange={setDesertWetMult}
                currentRun={currentRun}
                tabHistory={tabHistory}
                selectedItemId={selectedItemId}
                onSelectRun={(r) => applyRun(r, true)}
                onFocusItem={handleFocusItem}
              />
            )}

            {tab === 'gnss_ew' && (
              <GnssEwTab
                windowMinutes={gnssWindowMinutes}
                onWindowMinutesChange={setGnssWindowMinutes}
                currentRun={currentRun}
                tabHistory={tabHistory}
                historyCells={gnssHistoryCells}
                busy={busy}
                selectedItemId={selectedItemId}
                onSelectRun={(r) => applyRun(r, true)}
                onFocusItem={handleFocusItem}
                onLoadHistoryCells={async () => {
                  setBusy('gnss-hist')
                  try {
                    const res = await operationalClient.listGNSSCells(resource)
                    setGnssHistoryCells(res.items ?? [])
                    setStatusNote(`Loaded ${res.total} retained PostGIS GNSS cells.`)
                  } catch (e) {
                    setError(e instanceof Error ? e.message : 'Failed to load GNSS cell ledger.')
                  } finally {
                    setBusy('')
                  }
                }}
              />
            )}
          </div>

          {/* Sticky Bottom Action Footer (matches Simulation Workbench standard) */}
          <div className="sim-sticky-footer ops-sticky-footer">
            <button
              type="button"
              className="ux-button ops-run-btn"
              data-primary="true"
              disabled={busy !== ''}
              onClick={() => void runCurrentSolution()}
            >
              {tab === 'gnss_ew' ? (
                <SignalIcon className="size-3.5 shrink-0" />
              ) : tab === 'desert_mobility' ? (
                <ActivityIcon className="size-3.5 shrink-0" />
              ) : (
                <PlayIcon className="size-3.5 shrink-0" />
              )}
              <span>
                {busy === tab
                  ? activeTabMeta.busyLabel
                  : tab === 'gnss_ew'
                    ? `Run ${gnssWindowMinutes}m Fusion`
                    : activeTabMeta.runLabel}
              </span>
            </button>

            {currentRun && (
              <button
                type="button"
                className="ux-button ops-footer-secondary"
                aria-pressed={overlayVisible}
                data-active={overlayVisible || undefined}
                title={overlayVisible ? 'Hide map overlay' : 'Show map overlay'}
                onClick={() =>
                  onOverlayChange(tab, overlayVisible ? null : currentRun.geojson, parseBounds(currentRun.summary))
                }
              >
                <LayersIcon className="size-3.5 shrink-0" />
                <span>{overlayVisible ? 'On Map' : 'Show'}</span>
              </button>
            )}

            {currentRun?.geojson?.features?.length ? (
              <button
                type="button"
                className="ux-button ops-footer-secondary"
                title="Export GeoJSON"
                aria-label="Export GeoJSON"
                onClick={() =>
                  downloadGeoJSON(`emad-${currentRun.solutionKind}-${currentRun.corridor}.geojson`, currentRun.geojson)
                }
              >
                <span>GeoJSON</span>
              </button>
            ) : null}
          </div>
        </>
      )}
    </div>
  )
}

export function OperationalSolutionsPanel(props: OperationalSolutionsPanelProps) {
  return (
    <SimPanelErrorBoundary panelName="Operational Solutions">
      <OperationalSolutionsPanelInner {...props} />
    </SimPanelErrorBoundary>
  )
}
