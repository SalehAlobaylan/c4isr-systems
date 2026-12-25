import type { OperationalSolutionRun } from '../operationalClient'
import { presentDesertVerdict, presentWaterPoolStatus } from './operationalLabels'
import { OpsBadge, OpsCollapsible, OpsFocusBtn, OpsKpiGrid, OpsProvenanceRow } from './OpsShared'

interface DesertMobilityTabProps {
  corridor: string
  onCorridorChange: (value: string) => void
  dustKm: string
  wetMult: string
  onDustChange: (value: string) => void
  onWetMultChange: (value: string) => void
  currentRun?: OperationalSolutionRun
  tabHistory: OperationalSolutionRun[]
  selectedItemId: string | null
  onSelectRun: (run: OperationalSolutionRun) => void
  onFocusItem: (id: string, lng: number, lat: number) => void
}

export function DesertMobilityTab({
  corridor,
  onCorridorChange,
  dustKm,
  wetMult,
  onDustChange,
  onWetMultChange,
  currentRun,
  tabHistory,
  selectedItemId,
  onSelectRun,
  onFocusItem,
}: DesertMobilityTabProps) {
  const hasOverrides = Boolean(dustKm.trim() !== '' || (wetMult.trim() !== '' && wetMult !== '1.0'))
  const tracks = (Array.isArray(currentRun?.details?.tracks) ? currentRun!.details!.tracks : []) as Array<Record<string, unknown>>
  const waterPools = (Array.isArray(currentRun?.details?.waterPools)
    ? currentRun!.details!.waterPools
    : []) as Array<Record<string, unknown>>

  const washouts = Number(currentRun?.summary.nisarWashoutTruePositives ?? 0)
  const duneFps = Number(currentRun?.summary.nisarDuneFalsePositives ?? 0)
  const sandClear = Number(currentRun?.summary.sandClearMaskPercent ?? 0)

  return (
    <div className="ops-tab-body">
      <div className="ops-section-header">
        <h3 className="ops-section-title">Desert Track Passability &amp; Water Pools</h3>
      </div>

      <OpsProvenanceRow
        methodology={
          <>
            3-pass NISAR L-band CCD (baseline ≥ 0.45 masks Nafud dune drift) + OmniCloudMask Sentinel-2 MNDWI/RBR over
            desert tracks (<bdi lang="ar">طرق صحراوية</bdi>) and ephemeral pools (<bdi lang="ar">تجمع مياه</bdi>).
          </>
        }
        currentRun={currentRun}
        tabHistory={tabHistory}
        onSelectRun={onSelectRun}
      />

      <label className="ops-field-label">
        <span>Desert Corridor</span>
        <select className="atlas-field" value={corridor} onChange={(e) => onCorridorChange(e.target.value)}>
          <option value="nafud_qassim">Al-Nafud &amp; Wadi Al-Rummah (Al-Qassim)</option>
          <option value="tuwaiq_hanifah">Tuwaiq Escarpment &amp; Wadi Hanifah</option>
          <option value="rub_al_khali">Rub&apos; al Khali Northern Rim &amp; Sabkha</option>
        </select>
      </label>

      <OpsCollapsible
        title="Environmental Overrides"
        badge={hasOverrides ? <OpsBadge tone="info">Active</OpsBadge> : undefined}
      >
        <div className="grid grid-cols-2 gap-2">
          <label className="ops-field-label">
            <span>CAMS Dust Vis (km)</span>
            <input
              className="atlas-field font-mono"
              type="number"
              step="0.5"
              placeholder="Track default"
              value={dustKm}
              onChange={(e) => onDustChange(e.target.value)}
            />
          </label>
          <label className="ops-field-label">
            <span>Sabkha Wetness ×</span>
            <input
              className="atlas-field font-mono"
              type="number"
              step="0.2"
              min="0"
              max="3"
              value={wetMult}
              onChange={(e) => onWetMultChange(e.target.value)}
            />
          </label>
        </div>
      </OpsCollapsible>

      {currentRun && (
        <>
          <OpsKpiGrid
            columns={3}
            items={[
              {
                label: 'Washouts',
                value: washouts,
                tone: washouts > 0 ? 'high' : 'positive',
              },
              {
                label: 'Dune FPs',
                value: duneFps,
                tone: duneFps === 0 ? 'positive' : 'caution',
                hint: 'NISAR L-band false positives on shifting dunes',
              },
              {
                label: 'Sand Clear',
                value: `${sandClear}%`,
                tone: sandClear >= 90 ? 'positive' : 'caution',
                hint: `Cloud mask: ${String(currentRun.summary.cloudMaskBackend ?? 'OmniCloudMask')}`,
              },
            ]}
          />

          {tracks.length > 0 && (
            <div className="ops-subsection">
              <div className="ops-subhead">
                <span>Desert Tracks</span>
                <span className="ops-subhead-count">{tracks.length}</span>
              </div>
              <ul className="ops-card-list">
                {tracks.map((tr) => {
                  const id = String(tr.trackId)
                  const verdict = presentDesertVerdict(String(tr.verdict ?? ''))
                  const factors = (tr.factors as Record<string, unknown> | undefined) ?? {}
                  const coords = Array.isArray(tr.coords) && tr.coords.length > 0 ? (tr.coords as number[][])[0] : null
                  return (
                    <li
                      key={id}
                      className="ops-card"
                      data-tone={verdict.tone}
                      data-selected={selectedItemId === id || undefined}
                    >
                      <div className="ops-card-head">
                        <div className="min-w-0 flex-1">
                          <strong className="ops-card-title">{String(tr.name)}</strong>
                          <div className="ops-badge-row mt-1">
                            <OpsBadge tone={verdict.tone}>{verdict.label}</OpsBadge>
                            <span className="ops-mono-muted">Hazard {String(tr.hazardScore)}</span>
                          </div>
                        </div>
                        {coords && (
                          <OpsFocusBtn
                            title={`Focus ${String(tr.name)}`}
                            onClick={() => onFocusItem(id, coords[0], coords[1])}
                          />
                        )}
                      </div>
                      <div className="ops-metric-strip">
                        {factors.reliefSlope != null && <span>Slope {String(factors.reliefSlope)}</span>}
                        {factors.wetSabkhaBogging != null && <span>Sabkha {String(factors.wetSabkhaBogging)}</span>}
                        {factors.aeolianSandDrift != null && <span>Drift {String(factors.aeolianSandDrift)}</span>}
                        {factors.dustVisibility != null && <span>Dust {String(factors.dustVisibility)}</span>}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          {waterPools.length > 0 && (
            <div className="ops-subsection">
              <div className="ops-subhead">
                <span>Ephemeral Water Pools</span>
                <span className="ops-subhead-count">{waterPools.length}</span>
              </div>
              <ul className="ops-card-list">
                {waterPools.map((wp) => {
                  const id = String(wp.id)
                  const st = presentWaterPoolStatus(String(wp.status ?? ''))
                  return (
                    <li
                      key={id}
                      className="ops-compact-row"
                      data-tone={st.tone}
                      data-selected={selectedItemId === id || undefined}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="ops-row-title">{String(wp.name)}</div>
                        <div className="ops-badge-row mt-1">
                          <OpsBadge tone={st.tone}>{st.label}</OpsBadge>
                          <span className="ops-mono-muted">
                            MNDWI {String(wp.mndwi)} · RBR {String(wp.rbr)}
                          </span>
                        </div>
                      </div>
                      <OpsFocusBtn onClick={() => onFocusItem(id, Number(wp.lon), Number(wp.lat))} />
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
