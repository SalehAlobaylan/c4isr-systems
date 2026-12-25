import { CrosshairIcon } from '@/components/icons'
import type { OperationalSolutionRun } from '../operationalClient'
import { presentOilRejection } from './operationalLabels'
import { OpsBadge, OpsCollapsible, OpsFocusBtn, OpsKpiGrid, OpsProvenanceRow } from './OpsShared'

interface OilSlickTabProps {
  corridor: string
  onCorridorChange: (value: string) => void
  latInput: string
  lonInput: string
  windOverride: string
  windDirOverride: string
  faiOverride: string
  onLatChange: (value: string) => void
  onLonChange: (value: string) => void
  onWindChange: (value: string) => void
  onWindDirChange: (value: string) => void
  onFaiChange: (value: string) => void
  opsPickActive: boolean
  onToggleOpsPick?: (active: boolean) => void
  currentRun?: OperationalSolutionRun
  tabHistory: OperationalSolutionRun[]
  busy: string
  selectedItemId: string | null
  onSelectRun: (run: OperationalSolutionRun) => void
  onFocusItem: (id: string, lng: number, lat: number) => void
  onQuickGateRun: (opts: { windSpeedMps?: number; faiAlgalScore?: number; clearWind?: boolean }) => void
}

export function OilSlickTab({
  corridor,
  onCorridorChange,
  latInput,
  lonInput,
  windOverride,
  windDirOverride,
  faiOverride,
  onLatChange,
  onLonChange,
  onWindChange,
  onWindDirChange,
  onFaiChange,
  opsPickActive,
  onToggleOpsPick,
  currentRun,
  tabHistory,
  busy,
  selectedItemId,
  onSelectRun,
  onFocusItem,
  onQuickGateRun,
}: OilSlickTabProps) {
  const hasOverrides = Boolean(latInput || lonInput || windOverride || windDirOverride || faiOverride)
  const gateValid = Boolean(currentRun?.summary.valid)
  const impacts = (Array.isArray(currentRun?.details?.impacts) ? currentRun!.details!.impacts : []) as Array<Record<string, unknown>>
  const upwind = (Array.isArray(currentRun?.details?.upwindCandidates)
    ? currentRun!.details!.upwindCandidates
    : []) as Array<Record<string, unknown>>
  const traj = (((currentRun?.details?.drift as Record<string, unknown> | undefined)?.trajectory) as Array<Record<string, unknown>> | undefined) ?? []
  const checkpoints = traj.filter((pt) => [0, 12, 24, 36, 48].includes(Number(pt.hour)))

  const fastestTti = impacts.length > 0 ? Number(impacts[0].timeToImpactHours ?? 0) : null

  return (
    <div className="ops-tab-body">
      <div className="ops-section-header">
        <h3 className="ops-section-title">Desalination Intake Oil-Slick Warning</h3>
      </div>

      <OpsProvenanceRow
        methodology="Applies spatially nearest coastal METAR wind gate (3–10 m/s), optical FAI algal-bloom rejection, and a 48h Ekman Lagrangian drift cone routed strictly to protected desalination intakes."
        currentRun={currentRun}
        tabHistory={tabHistory}
        onSelectRun={onSelectRun}
      />

      <div className="ops-sector-row">
        <label className="ops-field-label flex-1 min-w-0">
          <span>Coastal Sector</span>
          <select className="atlas-field" value={corridor} onChange={(e) => onCorridorChange(e.target.value)}>
            <option value="jubail">Jubail &amp; Ras Al-Khair Gulf Coast</option>
            <option value="jeddah">Jeddah &amp; Shoaiba Red Sea Coast</option>
            <option value="yanbu">Yanbu Industrial Corridor</option>
            <option value="jazan">Jazan Southern Red Sea Coast</option>
          </select>
        </label>
        {onToggleOpsPick && (
          <button
            type="button"
            className="ux-button ops-pick-btn"
            aria-pressed={opsPickActive}
            data-active={opsPickActive || undefined}
            title="Click on the map to pick a custom slick origin"
            onClick={() => onToggleOpsPick(!opsPickActive)}
          >
            <CrosshairIcon className="size-3.5 shrink-0" />
            <span>{opsPickActive ? 'Click map…' : 'Pick origin'}</span>
          </button>
        )}
      </div>

      {(latInput || lonInput) && (
        <div className="ops-inline-meta">
          <span className="ops-mono-muted">
            Custom origin: {latInput || '—'}°, {lonInput || '—'}°
          </span>
          <button
            type="button"
            className="ux-button ops-compact-btn"
            onClick={() => {
              onLatChange('')
              onLonChange('')
            }}
          >
            Reset
          </button>
        </div>
      )}

      <OpsCollapsible
        title="Overrides &amp; Gate Tests"
        badge={hasOverrides ? <OpsBadge tone="info">Active</OpsBadge> : undefined}
      >
        <div className="grid grid-cols-2 gap-2">
          <label className="ops-field-label">
            <span>Slick Lat</span>
            <input
              className="atlas-field font-mono"
              type="number"
              step="0.005"
              placeholder="Corridor default"
              value={latInput}
              onChange={(e) => onLatChange(e.target.value)}
            />
          </label>
          <label className="ops-field-label">
            <span>Slick Lon</span>
            <input
              className="atlas-field font-mono"
              type="number"
              step="0.005"
              placeholder="Corridor default"
              value={lonInput}
              onChange={(e) => onLonChange(e.target.value)}
            />
          </label>
          <label className="ops-field-label">
            <span>Wind speed (m/s)</span>
            <input
              className="atlas-field font-mono"
              type="number"
              step="0.5"
              placeholder="Nearest METAR"
              value={windOverride}
              onChange={(e) => onWindChange(e.target.value)}
            />
          </label>
          <label className="ops-field-label">
            <span>Wind from (°)</span>
            <input
              className="atlas-field font-mono"
              type="number"
              step="5"
              placeholder="METAR / 38°"
              value={windDirOverride}
              onChange={(e) => onWindDirChange(e.target.value)}
            />
          </label>
        </div>
        <label className="ops-field-label">
          <span>FAI algal score (≥ 0.02 rejects algal bloom)</span>
          <input
            className="atlas-field font-mono"
            type="number"
            step="0.01"
            placeholder="0.004"
            value={faiOverride}
            onChange={(e) => onFaiChange(e.target.value)}
          />
        </label>
        <div className="ops-card-actions">
          <button
            type="button"
            className="ux-button ops-compact-btn"
            disabled={busy !== ''}
            onClick={() => onQuickGateRun({ clearWind: true })}
          >
            Nearest METAR
          </button>
          <button
            type="button"
            className="ux-button ops-compact-btn"
            disabled={busy !== ''}
            onClick={() => onQuickGateRun({ windSpeedMps: 1.8 })}
          >
            Test Calm (1.8 m/s)
          </button>
          <button
            type="button"
            className="ux-button ops-compact-btn"
            disabled={busy !== ''}
            onClick={() => onQuickGateRun({ windSpeedMps: 6.2, faiAlgalScore: 0.05 })}
          >
            Test Algal (0.05)
          </button>
        </div>
      </OpsCollapsible>

      {currentRun && (
        <>
          <OpsKpiGrid
            columns={3}
            items={[
              {
                label: 'SAR Gate',
                value: gateValid ? 'Valid' : 'Rejected',
                tone: gateValid ? 'positive' : 'caution',
              },
              {
                label: 'Wind',
                value: `${Number(currentRun.summary.windSpeedMps ?? 0).toFixed(1)} m/s`,
                tone: 'info',
                hint: `From ${Number(currentRun.summary.windFromDeg ?? 0).toFixed(0)}° (${String(currentRun.summary.windSource ?? '')})`,
              },
              {
                label: 'Fastest TTI',
                value: fastestTti !== null ? `${fastestTti}h` : 'Clear',
                tone: fastestTti !== null ? (fastestTti <= 24 ? 'critical' : 'high') : 'positive',
              },
            ]}
          />

          <p className="ops-mono-muted">
            {gateValid
              ? `Wind ${Number(currentRun.summary.windSpeedMps ?? 0).toFixed(1)} m/s from ${Number(currentRun.summary.windFromDeg ?? 0).toFixed(0)}° · ${String(currentRun.summary.windSource ?? '')}`
              : presentOilRejection(String(currentRun.summary.rejectionReason ?? ''))}
          </p>

          {impacts.length > 0 ? (
            <div className="ops-subsection">
              <div className="ops-subhead">
                <span>Impacted Desalination Intakes</span>
                <span className="ops-subhead-count">{impacts.length}</span>
              </div>
              <ul className="ops-card-list">
                {impacts.map((imp) => (
                  <li key={String(imp.intakeId)} className="ops-card" data-tone="critical">
                    <div className="ops-card-head">
                      <strong className="ops-card-title">{String(imp.intakeName)}</strong>
                      <OpsBadge tone="critical">TTI {String(imp.timeToImpactHours)}h</OpsBadge>
                    </div>
                    <p className="ops-mono-muted">Closest approach: {Number(imp.closestDistanceM ?? 0).toLocaleString()}m</p>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="ops-empty-note">No desalination intake impacted within the 48h drift window.</p>
          )}

          {checkpoints.length > 0 && (
            <div className="ops-subsection">
              <div className="ops-subhead">
                <span>48h Drift Timeline</span>
                <span className="ops-mono-muted">Click node to pan</span>
              </div>
              <div className="ops-timeline" role="group" aria-label="48-hour drift checkpoints">
                {checkpoints.map((pt) => {
                  const id = `drift-${String(pt.hour)}`
                  return (
                    <button
                      key={id}
                      type="button"
                      className="ops-timeline-node"
                      data-selected={selectedItemId === id || undefined}
                      title={`Center map on +${String(pt.hour)}h drift position (${Number(pt.lat).toFixed(3)}°, ${Number(pt.lon).toFixed(3)}°)`}
                      onClick={() => onFocusItem(id, Number(pt.lon), Number(pt.lat))}
                    >
                      <strong>+{String(pt.hour)}h</strong>
                      <span>{Number(pt.lat).toFixed(2)}°</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {upwind.length > 0 && (
            <div className="ops-subsection">
              <div className="ops-subhead">
                <span>Upwind t−24h Candidates</span>
                <OpsBadge tone="neutral">Non-Attribution</OpsBadge>
              </div>
              <ul className="ops-card-list">
                {upwind.map((cand, idx) => {
                  const id = `upwind-${idx}`
                  return (
                    <li key={id} className="ops-compact-row" data-tone="caution" data-selected={selectedItemId === id || undefined}>
                      <div className="min-w-0 flex-1">
                        <div className="ops-row-title font-mono">MMSI {String(cand.mmsi)}</div>
                        <div className="ops-mono-muted">{String(cand.distanceToUpwindTrackM)}m from backtrack</div>
                      </div>
                      {cand.lat != null && cand.lon != null && (
                        <OpsFocusBtn onClick={() => onFocusItem(id, Number(cand.lon), Number(cand.lat))} />
                      )}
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
