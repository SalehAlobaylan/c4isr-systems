import { MapPinIcon } from '@/components/icons'
import type { OperationalSolutionRun, RoadVerdictRecord } from '../operationalClient'
import { presentFieldVerdict, presentRecoveryStage, presentRoadStatus } from './operationalLabels'
import { OpsBadge, OpsFocusBtn, OpsKpiGrid, OpsProvenanceRow } from './OpsShared'

interface RoadTriageTabProps {
  corridor: string
  onCorridorChange: (value: string) => void
  currentRun?: OperationalSolutionRun
  tabHistory: OperationalSolutionRun[]
  busy: string
  selectedItemId: string | null
  onSelectRun: (run: OperationalSolutionRun) => void
  onFocusItem: (id: string, lng: number, lat: number) => void
  onRecordVerdict: (segmentId: string, verdict: RoadVerdictRecord['verdict']) => void
}

const VERDICT_OPTIONS: ReadonlyArray<{
  value: RoadVerdictRecord['verdict']
  label: string
  tone: 'critical' | 'caution' | 'positive'
}> = [
  { value: 'confirmed_closed', label: 'Closed', tone: 'critical' },
  { value: 'under_inspection', label: 'Inspecting', tone: 'caution' },
  { value: 'cleared_reopened', label: 'Cleared', tone: 'positive' },
]

export function RoadTriageTab({
  corridor,
  onCorridorChange,
  currentRun,
  tabHistory,
  busy,
  selectedItemId,
  onSelectRun,
  onFocusItem,
  onRecordVerdict,
}: RoadTriageTabProps) {
  const hubFeature = currentRun?.geojson?.features?.find((f) => f.properties?.status === 'emergency_service_hub')
  const hubPoint = hubFeature?.geometry.type === 'Point' ? hubFeature.geometry.coordinates : null
  const segments = (Array.isArray(currentRun?.details?.segments)
    ? currentRun!.details!.segments
    : []) as Array<Record<string, unknown>>
  const recoveryQueue = (Array.isArray(currentRun?.details?.recoveryQueue)
    ? currentRun!.details!.recoveryQueue
    : []) as Array<Record<string, unknown>>

  const obstructedCount = Number(currentRun?.summary.highConfidenceObstructed ?? 0)
  const bridgesPassable = Number(currentRun?.summary.elevatedBridgesPassable ?? 0)
  const isolatedPop = Number(currentRun?.summary.totalWorldPopIsolated ?? 0)
  const indReports = Number(currentRun?.summary.independentMunicipalReports ?? 0)
  const rawReports = Number(currentRun?.summary.rawMunicipalReports ?? 0)

  return (
    <div className="ops-tab-body">
      <div className="ops-section-header">
        <div>
          <h3 className="ops-section-title">Road-Closure Triage &amp; Hospital Access</h3>
        </div>
      </div>

      <OpsProvenanceRow
        methodology="Fuses OPERA DSWx-S1, Sentinel-2 MNDWI (OmniCloudMask), and NISAR/PWTT against road graphs—separating elevated bridges from flooded underpasses while keeping 940 municipal, satellite, and field-inspector records independent."
        currentRun={currentRun}
        tabHistory={tabHistory}
        onSelectRun={onSelectRun}
      />

      <label className="ops-field-label">
        <span>Corridor</span>
        <select className="atlas-field" value={corridor} onChange={(e) => onCorridorChange(e.target.value)}>
          <option value="riyadh">Riyadh — Wadi Hanifah &amp; King Fahd Corridor</option>
          <option value="jeddah">Jeddah — Al-Harazat &amp; King Abdulaziz Tunnel</option>
          <option value="asir">Asir — Abha–Al-Soudah Escarpment</option>
        </select>
      </label>

      {currentRun && (
        <>
          <OpsKpiGrid
            columns={3}
            items={[
              {
                label: 'Obstructed',
                value: obstructedCount,
                tone: obstructedCount > 0 ? 'critical' : 'positive',
              },
              {
                label: 'Bridges Clear',
                value: bridgesPassable,
                tone: bridgesPassable > 0 ? 'positive' : 'neutral',
              },
              {
                label: 'Isolated Pop',
                value: isolatedPop >= 1000 ? `${(isolatedPop / 1000).toFixed(1)}k` : isolatedPop.toLocaleString(),
                tone: isolatedPop > 0 ? 'high' : 'neutral',
                hint: `${isolatedPop.toLocaleString()} estimated isolated residents (WorldPop)`,
              },
            ]}
          />

          <div className="ops-inline-meta">
            <span>
              940 dedup: <strong>{indReports}</strong> independent / {rawReports} raw
            </span>
            {hubPoint && (
              <button
                type="button"
                className="ux-button ops-compact-btn"
                title={`Focus ${String(hubFeature?.properties?.title ?? 'Hospital / SRCA Hub')}`}
                onClick={() => onFocusItem('hub-srca', hubPoint[0], hubPoint[1])}
              >
                <MapPinIcon className="size-3 shrink-0" />
                <span>SRCA / Hospital Hub</span>
              </button>
            )}
          </div>

          {segments.length > 0 && (
            <div className="ops-subsection">
              <div className="ops-subhead">
                <span>Ranked Segments</span>
                <span className="ops-subhead-count">{segments.length}</span>
              </div>
              <ul className="ops-card-list">
                {segments.map((seg) => {
                  const sid = String(seg.segmentId)
                  const mun = Number((seg.municipalReport as Record<string, unknown> | undefined)?.reportCount ?? 0)
                  const satScore = Number((seg.satelliteIndicator as Record<string, unknown> | undefined)?.radarDamageScore ?? 0)
                  const verdictRaw = String(seg.fieldInspectorVerdict || 'pending_field_inspection')
                  const status = presentRoadStatus(String(seg.status ?? ''))
                  const verdict = presentFieldVerdict(verdictRaw)
                  const coords = Array.isArray(seg.coords) && seg.coords.length > 0 ? (seg.coords as number[][])[0] : null
                  const detourMin = Number(seg.detourMinutes ?? 0)

                  return (
                    <li
                      key={sid}
                      className="ops-card"
                      data-tone={status.tone}
                      data-selected={selectedItemId === sid || undefined}
                    >
                      <div className="ops-card-head">
                        <div className="min-w-0 flex-1">
                          <div className="ops-card-title-row">
                            <span className="ops-rank-chip">#{String(seg.rank)}</span>
                            <strong className="ops-card-title">{String(seg.name)}</strong>
                          </div>
                          <div className="ops-badge-row mt-1">
                            <OpsBadge tone={status.tone}>{status.label}</OpsBadge>
                          </div>
                        </div>
                        {coords && (
                          <OpsFocusBtn
                            title={`Focus ${String(seg.name)}`}
                            onClick={() => onFocusItem(sid, coords[0], coords[1])}
                          />
                        )}
                      </div>

                      {/* 3 Independent Epistemic Evidence Channels */}
                      <div className="ops-epistemic-grid">
                        <div className="ops-epistemic-cell" title={`${mun} municipal 940 reports`}>
                          <span className="ops-epistemic-k">940 Calls</span>
                          <strong className="ops-epistemic-v">{mun}</strong>
                        </div>
                        <div className="ops-epistemic-cell" title={`SAR PWTT radar damage score ${satScore.toFixed(1)}`}>
                          <span className="ops-epistemic-k">SAR PWTT</span>
                          <strong className="ops-epistemic-v">{satScore.toFixed(1)}</strong>
                        </div>
                        <div className="ops-epistemic-cell" data-tone={verdict.tone} title={`Field inspector: ${verdict.label}`}>
                          <span className="ops-epistemic-k">Field</span>
                          <strong className="ops-epistemic-v">{verdict.shortLabel ?? verdict.label}</strong>
                        </div>
                      </div>

                      <div className="ops-metric-strip">
                        <span>VoI {Number(seg.voiScore ?? 0).toLocaleString()}</span>
                        <span>
                          {Number(seg.baselineDistanceM ?? 0).toLocaleString()}m →{' '}
                          {Number(seg.verifiedDistanceM ?? 0).toLocaleString()}m
                          {detourMin > 0 ? ` (+${detourMin}m)` : ''}
                        </span>
                        <span>Pop {Number(seg.worldPopIsolated ?? 0).toLocaleString()}</span>
                      </div>

                      {/* Segmented Field Inspector Verdict Control */}
                      <div className="ops-verdict-group" role="group" aria-label={`Field verdict for ${String(seg.name)}`}>
                        {VERDICT_OPTIONS.map((opt) => {
                          const active = verdictRaw === opt.value
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              className="ops-verdict-btn"
                              aria-pressed={active}
                              data-tone={active ? opt.tone : undefined}
                              disabled={busy !== ''}
                              onClick={() => onRecordVerdict(sid, opt.value)}
                            >
                              {opt.label}
                            </button>
                          )
                        })}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          {recoveryQueue.length > 0 && (
            <div className="ops-subsection">
              <div className="ops-subhead">
                <span>FEMA / NIST Recovery Queue</span>
                <span className="ops-subhead-count">{recoveryQueue.length}</span>
              </div>
              <ul className="ops-card-list">
                {recoveryQueue.map((fac, i) => {
                  const stage = presentRecoveryStage(String(fac.stage ?? fac.recoveryStage ?? 'recovery'))
                  const pri = fac.priorityPerInspectionHour ?? fac.priorityScore ?? '—'
                  return (
                    <li key={String(fac.facilityId ?? i)} className="ops-compact-row" data-tone={stage.tone}>
                      <div className="min-w-0 flex-1">
                        <div className="ops-row-title">{String(fac.name)}</div>
                        <div className="ops-badge-row mt-1">
                          <OpsBadge tone={stage.tone}>{stage.label}</OpsBadge>
                          <span className="ops-mono-muted">Priority {String(pri)}/hr</span>
                        </div>
                      </div>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  )
}
