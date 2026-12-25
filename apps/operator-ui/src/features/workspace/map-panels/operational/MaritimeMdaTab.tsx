import { useState } from 'react'
import { PlusIcon } from '@/components/icons'
import type { AISWatchbox, OperationalSolutionRun } from '../operationalClient'
import {
  presentCoverageState,
  presentMaritimeClass,
  presentWatchboxMode,
} from './operationalLabels'
import { OpsBadge, OpsCollapsible, OpsFocusBtn, OpsKpiGrid, OpsProvenanceRow } from './OpsShared'

interface MaritimeMdaTabProps {
  corridor: string
  onCorridorChange: (value: string) => void
  simulateAisGap: boolean
  onSimulateAisGapChange: (value: boolean) => void
  currentRun?: OperationalSolutionRun
  tabHistory: OperationalSolutionRun[]
  watchboxes: AISWatchbox[]
  viewportBounds?: [number, number, number, number]
  busy: string
  selectedItemId: string | null
  swathSchedule: { watchboxName: string; passes: Array<Record<string, unknown>> } | null
  onSelectRun: (run: OperationalSolutionRun) => void
  onFocusItem: (id: string, lng: number, lat: number) => void
  onCreateWatchbox: (input: { name: string; bounds: string; mode: AISWatchbox['mode'] }) => Promise<boolean>
  onArmSwathBurst: (wb: AISWatchbox) => void
  onToggleWatchboxMode: (wb: AISWatchbox) => void
  onLogHeartbeat: (wb: AISWatchbox) => void
}

export function MaritimeMdaTab({
  corridor,
  onCorridorChange,
  simulateAisGap,
  onSimulateAisGapChange,
  currentRun,
  tabHistory,
  watchboxes,
  viewportBounds,
  busy,
  selectedItemId,
  swathSchedule,
  onSelectRun,
  onFocusItem,
  onCreateWatchbox,
  onArmSwathBurst,
  onToggleWatchboxMode,
  onLogHeartbeat,
}: MaritimeMdaTabProps) {
  const [subView, setSubView] = useState<'contacts' | 'watchboxes'>('contacts')
  const [showNewWatchbox, setShowNewWatchbox] = useState(false)
  const [newWbName, setNewWbName] = useState('')
  const [newWbBounds, setNewWbBounds] = useState('49.48, 26.72, 50.08, 27.04')
  const [newWbMode, setNewWbMode] = useState<AISWatchbox['mode']>('keyframe_60s')

  const fusion = (currentRun?.details?.fusion as Record<string, Array<Record<string, unknown>>> | undefined) ?? {}
  const sts = (currentRun?.details?.stsCandidates as Array<Record<string, unknown>> | undefined) ?? []
  const portContinuity = currentRun?.details?.portContinuity as Record<string, unknown> | undefined

  const darkCount = Number(currentRun?.summary.unmatchedDarkCount ?? 0)
  const stsCount = Number(currentRun?.summary.darkStsCount ?? 0)
  const ghostCount = Number(currentRun?.summary.ghostAisCount ?? 0)
  const matchedCount = Number(currentRun?.summary.matchedCount ?? 0)
  const gapCount = Number(currentRun?.summary.unobservedGapCount ?? 0)
  const cov = presentCoverageState(String(currentRun?.summary.aisCoverageState ?? 'complete'))

  const anomalyTotal = sts.length + (fusion.unmatchedSar?.length ?? 0) + (fusion.ghostOrSpoofedAis?.length ?? 0)

  const handleSubmitWatchbox = async () => {
    const ok = await onCreateWatchbox({ name: newWbName, bounds: newWbBounds, mode: newWbMode })
    if (ok) {
      setNewWbName('')
      setShowNewWatchbox(false)
    }
  }

  return (
    <div className="ops-tab-body">
      <div className="ops-section-header">
        <h3 className="ops-section-title">Port Continuity &amp; Dark STS Fusion</h3>
      </div>

      <OpsProvenanceRow
        methodology="Combines two-tier AIS watchboxes, Sentinel-1C/1D dual-pol SAR, and GEBCO bathymetry. Strictly verifies AIS coverage windows so gapped passes report honest AIS-unobserved status instead of false dark-vessel alerts."
        currentRun={currentRun}
        tabHistory={tabHistory}
        onSelectRun={onSelectRun}
      />

      <label className="ops-field-label">
        <span>Port &amp; Anchorage Corridor</span>
        <select className="atlas-field" value={corridor} onChange={(e) => onCorridorChange(e.target.value)}>
          <option value="jubail">Jubail Commercial Port &amp; Offshore Anchorage</option>
          <option value="ras_tanura">Ras Tanura Terminal &amp; Deep-Draft Anchorage</option>
          <option value="jeddah">Jeddah Islamic Port &amp; Red Sea Approaches</option>
          <option value="jazan">Jazan Port &amp; Southern Red Sea</option>
        </select>
      </label>

      <OpsCollapsible title="Gate &amp; AIS Gap Simulation" badge={simulateAisGap ? <OpsBadge tone="caution">Gap On</OpsBadge> : undefined}>
        <label className="ops-checkbox-row">
          <input type="checkbox" checked={simulateAisGap} onChange={(e) => onSimulateAisGapChange(e.target.checked)} />
          <span>Simulate AIS coverage gap (verify honest AIS-unobserved classification)</span>
        </label>
      </OpsCollapsible>

      {currentRun && (
        <>
          <OpsKpiGrid
            columns={3}
            items={[
              {
                label: 'Dark Vessels',
                value: darkCount,
                tone: darkCount > 0 ? 'high' : 'positive',
              },
              {
                label: 'Dark STS',
                value: stsCount,
                tone: stsCount > 0 ? 'critical' : 'positive',
              },
              {
                label: 'Ghost AIS',
                value: ghostCount,
                tone: ghostCount > 0 ? 'caution' : 'positive',
              },
            ]}
          />

          <div className="ops-inline-meta">
            <span>
              AIS Coverage: <OpsBadge tone={cov.tone}>{cov.label}</OpsBadge>
            </span>
            <span className="ops-mono-muted">
              Matched {matchedCount} · Rigs {String(currentRun.summary.persistentRigCount ?? 0)} · Suppressed{' '}
              {String(currentRun.summary.suppressedIntertidalCount ?? 0)}
              {gapCount > 0 ? ` · Gap ${gapCount}` : ''}
            </span>
          </div>

          {portContinuity && (
            <div
              className="ops-card"
              data-tone={portContinuity.spoofingDiscrepancyDetected ? 'high' : 'positive'}
            >
              <div className="ops-card-head">
                <strong className="ops-card-title">Port Reconciliation</strong>
                <OpsBadge tone={portContinuity.spoofingDiscrepancyDetected ? 'high' : 'positive'}>
                  SAR {String(portContinuity.physicalSarHullCount)} vs AIS {String(portContinuity.aisCooperativeCount)} (Δ{' '}
                  {String(portContinuity.sarMinusAisDelta)})
                </OpsBadge>
              </div>
              <p className="ops-card-sub">
                {portContinuity.spoofingDiscrepancyDetected
                  ? 'Physical SAR hull count diverges from cooperative AIS broadcasts.'
                  : 'Physical SAR hull count matches cooperative AIS broadcasts.'}
              </p>
            </div>
          )}
        </>
      )}

      {/* Inner Switcher: Contacts vs Standing Watchboxes */}
      <div className="ops-inner-tabs" role="tablist" aria-label="Maritime detail view">
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'contacts'}
          onClick={() => setSubView('contacts')}
        >
          Contacts &amp; STS ({anomalyTotal + (fusion.matched?.length ?? 0)})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'watchboxes'}
          onClick={() => setSubView('watchboxes')}
        >
          Watchboxes ({watchboxes.length})
        </button>
      </div>

      {subView === 'contacts' ? (
        currentRun ? (
          <div className="ops-subsection">
            <ul className="ops-card-list">
              {sts.map((s, idx) => {
                const id = `sts-${idx}`
                return (
                  <li key={id} className="ops-compact-row" data-tone="critical" data-selected={selectedItemId === id || undefined}>
                    <div className="min-w-0 flex-1">
                      <div className="ops-row-title">Dark STS Pair</div>
                      <div className="ops-mono-muted">
                        Separation {String(s.separationM)}m · Depth {String(s.depthM)}m
                      </div>
                    </div>
                    {s.lat != null && s.lon != null && (
                      <OpsFocusBtn onClick={() => onFocusItem(id, Number(s.lon), Number(s.lat))} />
                    )}
                  </li>
                )
              })}
              {(fusion.unmatchedSar ?? []).map((u) => {
                const id = String(u.detectionId)
                const cls = presentMaritimeClass(String(u.classification ?? ''))
                return (
                  <li key={id} className="ops-compact-row" data-tone={cls.tone} data-selected={selectedItemId === id || undefined}>
                    <div className="min-w-0 flex-1">
                      <div className="ops-row-title">{cls.label}</div>
                      <div className="ops-mono-muted">Hull length {String(u.lengthM)}m · Unmatched SAR</div>
                    </div>
                    <OpsFocusBtn onClick={() => onFocusItem(id, Number(u.lon), Number(u.lat))} />
                  </li>
                )
              })}
              {(fusion.ghostOrSpoofedAis ?? []).map((g) => {
                const id = `ghost-${String(g.mmsi)}`
                return (
                  <li key={id} className="ops-compact-row" data-tone="caution" data-selected={selectedItemId === id || undefined}>
                    <div className="min-w-0 flex-1">
                      <div className="ops-row-title">Ghost / Spoofed AIS</div>
                      <div className="ops-mono-muted">MMSI {String(g.mmsi)} · No SAR hull</div>
                    </div>
                    <OpsFocusBtn onClick={() => onFocusItem(id, Number(g.lon), Number(g.lat))} />
                  </li>
                )
              })}
            </ul>

            {(fusion.matched?.length ?? 0) > 0 && (
              <OpsCollapsible title={`Cooperative Matched Vessels (${fusion.matched!.length})`}>
                <ul className="ops-card-list">
                  {fusion.matched!.map((m) => {
                    const id = String(m.detectionId)
                    return (
                      <li key={id} className="ops-compact-row" data-tone="positive" data-selected={selectedItemId === id || undefined}>
                        <div className="min-w-0 flex-1">
                          <div className="ops-row-title">MMSI {String(m.mmsi)}</div>
                          <div className="ops-mono-muted">Azimuth residual {String(m.residualDistanceM)}m</div>
                        </div>
                        {m.lat != null && m.lon != null && (
                          <OpsFocusBtn onClick={() => onFocusItem(id, Number(m.lon), Number(m.lat))} />
                        )}
                      </li>
                    )
                  })}
                </ul>
              </OpsCollapsible>
            )}
          </div>
        ) : (
          <p className="ops-empty-note">Run Maritime SAR+AIS MDA to inspect port reconciliation and dark-vessel contacts.</p>
        )
      ) : (
        <div className="ops-subsection">
          <div className="ops-subhead">
            <span>Standing AIS Watchboxes</span>
            <button
              type="button"
              className="ux-button ops-compact-btn"
              onClick={() => setShowNewWatchbox((v) => !v)}
            >
              <PlusIcon className="size-3 shrink-0" />
              <span>{showNewWatchbox ? 'Cancel' : 'New Watchbox'}</span>
            </button>
          </div>

          {showNewWatchbox && (
            <div className="ops-card" data-tone="info">
              <label className="ops-field-label">
                <span>Watchbox name</span>
                <input
                  className="atlas-field"
                  placeholder="e.g. Yanbu Offshore Approach"
                  value={newWbName}
                  onChange={(e) => setNewWbName(e.target.value)}
                />
              </label>
              <label className="ops-field-label">
                <span>Bounds [west, south, east, north]</span>
                <input
                  className="atlas-field font-mono"
                  value={newWbBounds}
                  onChange={(e) => setNewWbBounds(e.target.value)}
                />
              </label>
              <div className="ops-card-actions">
                {viewportBounds && (
                  <button
                    type="button"
                    className="ux-button ops-compact-btn"
                    onClick={() => setNewWbBounds(viewportBounds.map((v) => v.toFixed(4)).join(', '))}
                  >
                    Use viewport
                  </button>
                )}
                <select
                  aria-label="Watchbox mode"
                  className="atlas-field flex-1"
                  value={newWbMode}
                  onChange={(e) => setNewWbMode(e.target.value as AISWatchbox['mode'])}
                >
                  <option value="keyframe_60s">Tier 1: Keyframe 60s</option>
                  <option value="swath_burst_raw">Tier 2: Swath Burst Raw</option>
                </select>
                <button
                  type="button"
                  className="ux-button ops-compact-btn"
                  data-primary="true"
                  disabled={busy !== ''}
                  onClick={() => void handleSubmitWatchbox()}
                >
                  Create
                </button>
              </div>
            </div>
          )}

          <ul className="ops-card-list">
            {watchboxes.map((wb) => {
              const modeInfo = presentWatchboxMode(wb.mode)
              const covInfo = presentCoverageState(wb.coverageState)
              return (
                <li key={wb.id} className="ops-card" data-tone={covInfo.tone}>
                  <div className="ops-card-head">
                    <strong className="ops-card-title">{wb.name}</strong>
                    <div className="ops-badge-row">
                      <OpsBadge tone={modeInfo.tone}>{modeInfo.shortLabel ?? modeInfo.label}</OpsBadge>
                      <OpsBadge tone={covInfo.tone}>{covInfo.label}</OpsBadge>
                    </div>
                  </div>
                  <div className="ops-card-actions">
                    <button
                      type="button"
                      className="ux-button ops-compact-btn"
                      disabled={busy !== ''}
                      onClick={() => onArmSwathBurst(wb)}
                    >
                      Arm Swath Burst
                    </button>
                    <button
                      type="button"
                      className="ux-button ops-compact-btn"
                      disabled={busy !== ''}
                      onClick={() => onToggleWatchboxMode(wb)}
                    >
                      Switch to {wb.mode === 'swath_burst_raw' ? '60s' : 'Burst'}
                    </button>
                    <button
                      type="button"
                      className="ux-button ops-compact-btn"
                      disabled={busy !== ''}
                      onClick={() => onLogHeartbeat(wb)}
                    >
                      Log Heartbeat
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>

          {swathSchedule && swathSchedule.passes.length > 0 && (
            <div className="ops-card" data-tone="info">
              <strong className="ops-card-title">
                Swath Burst Windows — {swathSchedule.watchboxName} ({swathSchedule.passes.length})
              </strong>
              <ul className="ops-pass-list">
                {swathSchedule.passes.map((p, idx) => (
                  <li key={idx}>
                    <span>{String(p.sensor ?? p.sensorKey)}</span>
                    <span>
                      {String(p.passTimeUtc ?? p.passTime ?? p.at ?? '').slice(0, 16)}Z ({String(p.lookSide ?? 'right')})
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
