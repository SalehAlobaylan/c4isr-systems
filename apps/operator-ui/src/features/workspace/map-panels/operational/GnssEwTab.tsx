import type { OperationalSolutionRun } from '../operationalClient'
import { presentGnssClass } from './operationalLabels'
import { OpsBadge, OpsCollapsible, OpsFocusBtn, OpsKpiGrid, OpsProvenanceRow } from './OpsShared'

interface GnssEwTabProps {
  windowMinutes: number
  onWindowMinutesChange: (value: number) => void
  currentRun?: OperationalSolutionRun
  tabHistory: OperationalSolutionRun[]
  historyCells: Array<Record<string, unknown>>
  busy: string
  selectedItemId: string | null
  onSelectRun: (run: OperationalSolutionRun) => void
  onFocusItem: (id: string, lng: number, lat: number) => void
  onLoadHistoryCells: () => void
}

export function GnssEwTab({
  windowMinutes,
  onWindowMinutesChange,
  currentRun,
  tabHistory,
  historyCells,
  busy,
  selectedItemId,
  onSelectRun,
  onFocusItem,
  onLoadHistoryCells,
}: GnssEwTabProps) {
  const multiDomain = Number(currentRun?.summary.confirmedMultiDomainCount ?? 0)
  const singleDomain = Number(currentRun?.summary.singleDomainAnomalyCount ?? 0)
  const aisJumps = Number(currentRun?.summary.aisSpoofAnomalyCount ?? 0)
  const emitter = currentRun?.details?.emitterEstimate as Record<string, unknown> | undefined
  const cells = (Array.isArray(currentRun?.details?.cells) ? currentRun!.details!.cells : []) as Array<Record<string, unknown>>
  const anomalies = (Array.isArray(currentRun?.details?.aisSpoofAnomalies)
    ? currentRun!.details!.aisSpoofAnomalies
    : []) as Array<Record<string, unknown>>

  return (
    <div className="ops-tab-body">
      <div className="ops-section-header">
        <h3 className="ops-section-title">Cross-Domain Air/Sea GNSS Degradation</h3>
      </div>

      <OpsProvenanceRow
        methodology="Fuses ADS-B NACp/NIC drops, baro-geometric altitude divergence, SeaSpoofFinder AIS kinematic jumps, and SAR ghost-AIS mismatches into spatially indexed degradation cells."
        currentRun={currentRun}
        tabHistory={tabHistory}
        onSelectRun={onSelectRun}
      />

      <div className="ops-sector-row">
        <label className="ops-field-label flex-1 min-w-0">
          <span>Fusion Window</span>
          <select
            className="atlas-field"
            value={windowMinutes}
            onChange={(e) => onWindowMinutesChange(Number(e.target.value))}
          >
            <option value={15}>Last 15 minutes (real-time EW)</option>
            <option value={60}>Last 1 hour</option>
            <option value={360}>Last 6 hours</option>
            <option value={1440}>Last 24 hours</option>
          </select>
        </label>
        <button
          type="button"
          className="ux-button ops-pick-btn"
          disabled={busy !== ''}
          onClick={onLoadHistoryCells}
        >
          {busy === 'gnss-hist' ? 'Loading…' : 'Cell Ledger'}
        </button>
      </div>

      {currentRun && (
        <>
          <OpsKpiGrid
            columns={3}
            items={[
              {
                label: 'Multi-Domain',
                value: multiDomain,
                tone: multiDomain > 0 ? 'critical' : 'positive',
              },
              {
                label: 'Single-Domain',
                value: singleDomain,
                tone: singleDomain > 0 ? 'caution' : 'neutral',
              },
              {
                label: 'AIS Jumps',
                value: aisJumps,
                tone: aisJumps > 0 ? 'high' : 'neutral',
              },
            ]}
          />

          {emitter && (
            <div className="ops-card" data-tone="high" data-selected={selectedItemId === 'gnss-emitter' || undefined}>
              <div className="ops-card-head">
                <div className="min-w-0 flex-1">
                  <strong className="ops-card-title">3D Radio-Horizon Bound</strong>
                  <div className="ops-mono-muted mt-0.5">
                    {String(emitter.estimatedLat)}°, {String(emitter.estimatedLon)}° · {String(emitter.minHorizonKm)}–
                    {String(emitter.maxHorizonKm)} km
                  </div>
                </div>
                <OpsFocusBtn
                  onClick={() => onFocusItem('gnss-emitter', Number(emitter.estimatedLon), Number(emitter.estimatedLat))}
                />
              </div>
            </div>
          )}

          {cells.length > 0 && (
            <div className="ops-subsection">
              <div className="ops-subhead">
                <span>Degraded Grid Cells</span>
                <span className="ops-subhead-count">{cells.length}</span>
              </div>
              <ul className="ops-card-list">
                {cells.map((cell) => {
                  const id = String(cell.cellKey)
                  const cls = presentGnssClass(String(cell.classification ?? ''))
                  return (
                    <li
                      key={id}
                      className="ops-compact-row"
                      data-tone={cls.tone}
                      data-selected={selectedItemId === id || undefined}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="ops-badge-row">
                          <OpsBadge tone={cls.tone}>{cls.label}</OpsBadge>
                        </div>
                        <div className="ops-mono-muted mt-1">
                          Air {String(cell.airDegradedCount)}/{String(cell.airTotalCount)} · Sea {String(cell.seaSpoofCount)} · SAR{' '}
                          {String(cell.sarGhostCount)}
                        </div>
                      </div>
                      {cell.centerLat != null && cell.centerLng != null && (
                        <OpsFocusBtn onClick={() => onFocusItem(id, Number(cell.centerLng), Number(cell.centerLat))} />
                      )}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          {anomalies.length > 0 && (
            <div className="ops-subsection">
              <div className="ops-subhead">
                <span>AIS Kinematic Jumps</span>
                <span className="ops-subhead-count">{anomalies.length}</span>
              </div>
              <ul className="ops-card-list">
                {anomalies.map((a, idx) => {
                  const id = `ais-jump-${idx}`
                  return (
                    <li
                      key={id}
                      className="ops-compact-row"
                      data-tone="high"
                      data-selected={selectedItemId === id || undefined}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="ops-row-title font-mono">MMSI {String(a.mmsi)}</div>
                        <div className="ops-mono-muted">
                          {Math.round(Number(a.impliedSpeedMps ?? 0) * 1.94384)} kt ·{' '}
                          {(Number(a.jumpDistanceM ?? 0) / 1000).toFixed(1)} km jump
                        </div>
                      </div>
                      {a.lat != null && a.lon != null && (
                        <OpsFocusBtn onClick={() => onFocusItem(id, Number(a.lon), Number(a.lat))} />
                      )}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          {historyCells.length > 0 && (
            <OpsCollapsible title={`Retained PostGIS Cell Ledger (${historyCells.length})`} defaultOpen>
              <p className="ops-mono-muted">
                {historyCells.length} distinct historical degradation cell{historyCells.length === 1 ? '' : 's'} stored in PostGIS.
              </p>
            </OpsCollapsible>
          )}

          <p className="ops-disclaimer">
            Observed navigation-quality indicator only; does not establish causal transmitter attribution.
          </p>
        </>
      )}
    </div>
  )
}
