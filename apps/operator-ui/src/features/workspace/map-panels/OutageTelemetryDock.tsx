import { useEffect } from 'react'
import type { OutageEdge, OutageEvaluation } from '@/lib/outageGraph'

interface OutageTelemetryDockProps {
  open: boolean
  edges: OutageEdge[]
  evaluation: OutageEvaluation
  onToggleEdge: (edgeId: number) => void
  onReset: () => void
  onClose: () => void
}

export function OutageTelemetryDock({
  open,
  edges,
  evaluation,
  onToggleEdge,
  onReset,
  onClose,
}: OutageTelemetryDockProps) {
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null

  const severedPairs = evaluation.pairDeltas.filter((p) => p.severed)

  return (
    <aside
      className="absolute right-16 top-14 z-20 w-96 max-w-[calc(100%-5rem)] rounded-md border border-[var(--emad-border-control)] bg-[var(--emad-surface-overlay)] p-3 text-xs text-[var(--emad-text-primary)] shadow-xl backdrop-blur"
      aria-label="C2 & Road Outage Rerouting"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--emad-border-subtle)] pb-2">
        <strong className="text-xs font-semibold">Outage Rerouting &amp; C2 Telemetry</strong>
        <div className="flex gap-1.5">
          {evaluation.severedCount > 0 && (
            <button type="button" className="ux-button text-xs" onClick={onReset}>
              Restore links
            </button>
          )}
          <button type="button" className="ux-button text-xs" onClick={onClose}>
            Close
          </button>
        </div>
      </div>

      <div className="mt-2 grid grid-cols-3 gap-2 font-mono text-xs">
        <div className="rounded border border-[var(--emad-border-subtle)] p-1.5">
          <div className="text-[var(--emad-text-secondary)]">Detour</div>
          <strong className="text-sm">+{(evaluation.detourDeltaS / 60).toFixed(1)} min</strong>
        </div>
        <div className="rounded border border-[var(--emad-border-subtle)] p-1.5">
          <div className="text-[var(--emad-text-secondary)]">Severed</div>
          <strong className="text-sm">{evaluation.severedCount} links</strong>
        </div>
        <div className="rounded border border-[var(--emad-border-subtle)] p-1.5">
          <div className="text-[var(--emad-text-secondary)]">C2 Latency</div>
          <strong className="text-sm">+{evaluation.c2LatencyDeltaMs} ms</strong>
        </div>
      </div>

      {severedPairs.length > 0 && (
        <div className="mt-2 rounded border border-[var(--emad-status-critical)] bg-[var(--emad-wash-critical)] px-2 py-1 text-xs text-[var(--emad-status-critical)]">
          Disconnected backbone: {severedPairs.map((p) => p.name).join(', ')}
        </div>
      )}

      <p className="mt-2 text-xs text-[var(--emad-text-secondary)]">
        Click any corridor on the map or list below ({edges.length} links) to simulate severance and Dijkstra rerouting.
      </p>

      <div className="mt-2 max-h-44 space-y-1 overflow-y-auto pr-1">
        {edges.map((ed) => {
          const isSevered = evaluation.severedEdgeIds.has(ed.id)
          const isReroute = evaluation.rerouteEdgeIds.has(ed.id)
          return (
            <button
              key={ed.id}
              type="button"
              className="flex w-full items-center justify-between rounded border border-[var(--emad-border-subtle)] px-2 py-1 text-left text-xs hover:bg-[var(--emad-surface-hover)]"
              aria-pressed={isSevered}
              onClick={() => onToggleEdge(ed.id)}
            >
              <span className="truncate font-mono">
                {ed.name || ed.highway}
              </span>
              <span className="ml-2 shrink-0 font-mono text-xs">
                {isSevered ? 'SEVERED' : isReroute ? 'REROUTE' : `${ed.travelS.toFixed(0)}s`}
              </span>
            </button>
          )
        })}
      </div>
    </aside>
  )
}
