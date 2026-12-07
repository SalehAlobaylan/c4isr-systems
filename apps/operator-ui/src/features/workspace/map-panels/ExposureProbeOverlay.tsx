import { useEffect } from 'react'
import type { ExposureChannel, IsoExposureResult } from '@/workers/exposureGrid.worker'

interface ExposureProbeOverlayProps {
  open: boolean
  channel: ExposureChannel
  targetValue: number
  result: IsoExposureResult | null
  pinnedAt?: [number, number] | null
  onUnpin?: () => void
  onChangeChannel: (ch: ExposureChannel) => void
  onChangeTarget: (val: number) => void
  onClose: () => void
}

const CHANNEL_UNITS: Record<ExposureChannel, string> = {
  population: 'est. persons',
  built: 'built index pts',
  risk: 'risk score pts',
}

export function ExposureProbeOverlay({
  open,
  channel,
  targetValue,
  result,
  pinnedAt = null,
  onUnpin,
  onChangeChannel,
  onChangeTarget,
  onClose,
}: ExposureProbeOverlayProps) {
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

  const built = result?.breakdown.builtPct ?? 0
  const water = result?.breakdown.waterPct ?? 0
  const openPct = result?.breakdown.openPct ?? 100
  const r = 24
  const c = 2 * Math.PI * r
  const builtLen = (built / 100) * c
  const waterLen = (water / 100) * c

  return (
    <aside
      className="absolute right-16 top-14 z-20 w-80 max-w-[calc(100%-5rem)] rounded-md border border-[var(--emad-border-control)] bg-[var(--emad-surface-overlay)] p-3 text-xs text-[var(--emad-text-primary)] shadow-xl backdrop-blur"
      aria-label="Iso-Exposure Probe"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--emad-border-subtle)] pb-2">
        <strong className="text-xs font-semibold">Iso-Exposure Probe</strong>
        <button type="button" className="ux-button text-xs" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-[var(--emad-text-secondary)]">
        <span className="font-mono">
          {pinnedAt
            ? `Pinned · ${pinnedAt[1].toFixed(3)}°, ${pinnedAt[0].toFixed(3)}°`
            : 'Live cursor · Click map to pin probe'}
        </span>
        {pinnedAt && onUnpin && (
          <button type="button" className="ux-button text-xs" onClick={onUnpin}>
            Unlock cursor
          </button>
        )}
      </div>

      <div className="mt-2 grid grid-cols-2 gap-2">
        <label className="block">
          <span className="text-xs text-[var(--emad-text-secondary)]">Channel</span>
          <select
            aria-label="Exposure channel"
            className="atlas-field mt-1 text-xs"
            value={channel}
            onChange={(e) => onChangeChannel(e.target.value as ExposureChannel)}
          >
            <option value="population">Population</option>
            <option value="built">Built mass</option>
            <option value="risk">Hazard risk</option>
          </select>
        </label>
        <label className="block">
          <span className="text-xs text-[var(--emad-text-secondary)]">
            Target ({CHANNEL_UNITS[channel]})
          </span>
          <select
            aria-label="Exposure threshold"
            className="atlas-field mt-1 text-xs"
            value={targetValue}
            onChange={(e) => onChangeTarget(Number(e.target.value))}
          >
            <option value={1000}>1,000</option>
            <option value={10000}>10,000</option>
            <option value={50000}>50,000</option>
          </select>
        </label>
      </div>

      <div className="mt-3 flex items-center gap-3">
        <svg width="64" height="64" viewBox="0 0 64 64" aria-label="Radial consequence breakdown">
          <circle cx="32" cy="32" r={r} fill="none" stroke="#64748b" strokeWidth="8" />
          <circle
            cx="32"
            cy="32"
            r={r}
            fill="none"
            stroke="#f59e0b"
            strokeWidth="8"
            strokeDasharray={`${builtLen} ${c}`}
            transform="rotate(-90 32 32)"
          />
          <circle
            cx="32"
            cy="32"
            r={r}
            fill="none"
            stroke="#38bdf8"
            strokeWidth="8"
            strokeDasharray={`${waterLen} ${c}`}
            strokeDashoffset={-builtLen}
            transform="rotate(-90 32 32)"
          />
        </svg>
        <div className="space-y-1 font-mono text-xs">
          <div>
            Radius:{' '}
            <strong>{result ? `${(result.radiusM / 1000).toFixed(2)} km` : 'Move cursor over map'}</strong>
          </div>
          {result && (
            <>
              <div>
                Enclosed: {result.areaKm2.toFixed(1)} km² · {Math.round(result.totalValue).toLocaleString()} {CHANNEL_UNITS[channel]}
              </div>
              {!result.reachedTarget && (
                <div className="text-[var(--emad-status-caution)]">
                  Max grid total ({Math.round(result.totalValue).toLocaleString()} &lt; {targetValue.toLocaleString()})
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2 text-[var(--emad-text-secondary)]">
                <span className="inline-flex items-center gap-1">
                  <span className="inline-block h-2.5 w-2.5 rounded-full bg-[#f59e0b]" aria-hidden="true" />
                  Built {built}%
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="inline-block h-2.5 w-2.5 rounded-full bg-[#38bdf8]" aria-hidden="true" />
                  Water {water}%
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="inline-block h-2.5 w-2.5 rounded-full bg-[#64748b]" aria-hidden="true" />
                  Open {openPct}%
                </span>
              </div>
            </>
          )}
        </div>
      </div>
    </aside>
  )
}
