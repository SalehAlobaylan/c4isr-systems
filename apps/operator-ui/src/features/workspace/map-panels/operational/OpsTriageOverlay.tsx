import { ArrowLeftIcon, PlayIcon, RefreshIcon } from '@/components/icons'
import type { OperationalAlert } from '../operationalClient'
import { presentAlertSeverity, presentAlertState, presentPlaybookName } from './operationalLabels'
import { OpsBadge, OpsFocusBtn } from './OpsShared'

interface OpsTriageOverlayProps {
  mode: 'alerts' | 'tip_cue'
  alerts: OperationalAlert[]
  tipCues: Array<Record<string, unknown>>
  busy: string
  onBack: () => void
  onRefreshAlerts: () => void
  onRunTipAndCue: () => void
  onFocusPoint: (lng: number, lat: number) => void
  onAcknowledgeAlert: (alertId: string) => void
  onResolveAlert: (alertId: string) => void
  onExecuteCue: (cue: Record<string, unknown>) => void
}

export function OpsTriageOverlay({
  mode,
  alerts,
  tipCues,
  busy,
  onBack,
  onRefreshAlerts,
  onRunTipAndCue,
  onFocusPoint,
  onAcknowledgeAlert,
  onResolveAlert,
  onExecuteCue,
}: OpsTriageOverlayProps) {
  return (
    <div className="ops-triage-view">
      <div className="ops-triage-head">
        <button type="button" className="ux-button ops-compact-btn" onClick={onBack}>
          <ArrowLeftIcon className="size-3.5 shrink-0" />
          <span>Back</span>
        </button>
        <strong className="ops-triage-title">
          {mode === 'alerts' ? `Live Operational Alerts (${alerts.length})` : `Tip-and-Cue Playbooks (${tipCues.length})`}
        </strong>
        {mode === 'alerts' ? (
          <button
            type="button"
            className="ux-button sim-icon-btn"
            onClick={onRefreshAlerts}
            aria-label="Refresh operational alerts"
            title="Refresh operational alerts"
          >
            <RefreshIcon className="size-3.5" />
          </button>
        ) : (
          <button
            type="button"
            className="ux-button ops-compact-btn"
            disabled={busy !== ''}
            onClick={onRunTipAndCue}
          >
            {busy === 'tip' ? 'Evaluating…' : 'Evaluate'}
          </button>
        )}
      </div>

      {mode === 'alerts' ? (
        alerts.length === 0 ? (
          <p className="ops-empty-note">No operational alerts recorded in this scope yet.</p>
        ) : (
          <ul className="ops-card-list">
            {alerts.slice(0, 20).map((al) => {
              const sev = presentAlertSeverity(al.severity)
              const st = presentAlertState(al.state)
              const center = al.sourceReference?.center as { lat?: number; lng?: number } | undefined
              return (
                <li key={al.id} className="ops-card" data-tone={al.state === 'RESOLVED' ? 'positive' : sev.tone}>
                  <div className="ops-card-head">
                    <strong className="ops-card-title">{al.title}</strong>
                    <div className="ops-badge-row">
                      <OpsBadge tone={sev.tone}>{sev.label}</OpsBadge>
                      <OpsBadge tone={st.tone}>{st.label}</OpsBadge>
                    </div>
                  </div>
                  {al.message && <p className="ops-card-sub">{al.message}</p>}
                  <div className="ops-card-actions">
                    {center?.lat != null && center?.lng != null && (
                      <OpsFocusBtn onClick={() => onFocusPoint(Number(center.lng), Number(center.lat))} />
                    )}
                    {al.state === 'ACTIVE' && (
                      <button
                        type="button"
                        className="ux-button ops-compact-btn"
                        disabled={busy !== ''}
                        onClick={() => onAcknowledgeAlert(al.id)}
                      >
                        Acknowledge
                      </button>
                    )}
                    {al.state !== 'RESOLVED' && (
                      <button
                        type="button"
                        className="ux-button ops-compact-btn"
                        disabled={busy !== ''}
                        onClick={() => onResolveAlert(al.id)}
                      >
                        Resolve
                      </button>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        )
      ) : tipCues.length === 0 ? (
        <div className="ops-empty-card">
          <p className="ops-empty-note">Evaluate autonomous sensor and watchbox playbooks across active solutions.</p>
          <button
            type="button"
            className="ux-button ops-compact-btn"
            data-primary="true"
            disabled={busy !== ''}
            onClick={onRunTipAndCue}
          >
            <PlayIcon className="size-3 shrink-0" />
            <span>{busy === 'tip' ? 'Evaluating…' : 'Evaluate Tip-and-Cue'}</span>
          </button>
        </div>
      ) : (
        <ul className="ops-card-list">
          {tipCues.map((c, idx) => {
            const sensors = Array.isArray(c.recommendedSensors) ? c.recommendedSensors.map(String) : []
            return (
              <li key={idx} className="ops-card" data-tone="info">
                <div className="ops-card-head">
                  <strong className="ops-card-title">{presentPlaybookName(String(c.playbook ?? ''))}</strong>
                  <button
                    type="button"
                    className="ux-button ops-compact-btn"
                    data-primary="true"
                    disabled={busy !== ''}
                    onClick={() => onExecuteCue(c)}
                  >
                    <PlayIcon className="size-3 shrink-0" />
                    <span>Run</span>
                  </button>
                </div>
                {sensors.length > 0 && (
                  <div className="ops-badge-row">
                    {sensors.map((sensor) => (
                      <OpsBadge key={sensor} tone="neutral">
                        {sensor}
                      </OpsBadge>
                    ))}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
