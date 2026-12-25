import { useState } from 'react'
import { processStore, useActiveProcesses, type ActiveProcess } from '@/stores/processes'

interface ActiveProcessesBarProps {
  onCancelProcess?: (proc: ActiveProcess) => void | Promise<void>
  onInspectProcess?: (proc: ActiveProcess) => void
}

/**
 * Alloy-Pearl compliant global background process monitor (OGC API - Processes
 * lifecycle: queued / running / completed / failed / canceled). Docked above
 * the map telemetry footer so long tiled scans and captures stay visible and
 * cancelable from any workspace panel.
 */
export function ActiveProcessesBar({ onCancelProcess, onInspectProcess }: ActiveProcessesBarProps) {
  const items = useActiveProcesses()
  const [expanded, setExpanded] = useState(true)

  if (items.length === 0) return null

  const running = items.filter((p) => p.status === 'queued' || p.status === 'running')
  const finishedCount = items.length - running.length

  return (
    <section
      aria-label="Active background processes"
      className="pointer-events-auto mx-3 mb-1 rounded border border-edge bg-panel px-3 py-2 text-ink shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <button
          type="button"
          className="font-semibold text-ink hover:underline"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          Active processes · {running.length} running
          {finishedCount > 0 ? ` · ${finishedCount} finished` : ''}
        </button>
        <div className="flex items-center gap-2">
          {finishedCount > 0 && (
            <button
              type="button"
              className="ux-button text-xs"
              onClick={() => processStore.clearFinished()}
            >
              Clear finished
            </button>
          )}
          <button
            type="button"
            className="ux-button text-xs"
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? 'Hide' : 'Show'}
          </button>
        </div>
      </div>

      {expanded && (
        <ul className="mt-2 space-y-2">
          {items.map((proc) => {
            const active = proc.status === 'queued' || proc.status === 'running'
            const cropDetail =
              proc.totalUnits && proc.totalUnits > 0
                ? `${proc.completedUnits ?? 0}/${proc.totalUnits} crops` +
                  (proc.skippedUnits ? ` (${proc.skippedUnits} skipped)` : '')
                : undefined
            const findingsDetail =
              typeof proc.findingsSoFar === 'number' ? `${proc.findingsSoFar} targets` : undefined

            return (
              <li
                key={proc.id}
                className="flex flex-wrap items-center justify-between gap-2 border-t border-edge pt-1.5 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-ink">{proc.title}</span>
                    <span className="ux-muted font-mono uppercase">{proc.status}</span>
                    {cropDetail && <span className="ux-muted font-mono">{cropDetail}</span>}
                    {findingsDetail && <span className="ux-muted font-mono">{findingsDetail}</span>}
                    {proc.stage && <span className="ux-muted truncate">{proc.stage}</span>}
                    {proc.errorCode && (
                      <span className="font-mono text-xs" role="alert">
                        {proc.errorCode}
                      </span>
                    )}
                  </div>
                  {active && (
                    <div
                      className="h-1.5 w-full overflow-hidden rounded bg-canvas"
                      role="progressbar"
                      aria-valuenow={Math.round(proc.progress)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label={`${proc.title} progress`}
                    >
                      <div
                        className="h-full bg-accent transition-all"
                        style={{ width: `${Math.max(4, Math.min(100, proc.progress))}%` }}
                      />
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  {active && proc.cancelable && onCancelProcess && (
                    <button
                      type="button"
                      className="ux-button text-xs"
                      onClick={() => void onCancelProcess(proc)}
                    >
                      Cancel
                    </button>
                  )}
                  {proc.status === 'completed' && onInspectProcess && (
                    <button
                      type="button"
                      className="ux-button text-xs"
                      data-primary="true"
                      onClick={() => onInspectProcess(proc)}
                    >
                      Inspect
                    </button>
                  )}
                  {!active && (
                    <button
                      type="button"
                      className="ux-button text-xs"
                      onClick={() => processStore.dismiss(proc.id)}
                    >
                      Dismiss
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
