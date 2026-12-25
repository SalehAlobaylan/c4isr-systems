import { useState, type ReactNode } from 'react'
import { ChevronDownIcon, ChevronRightIcon, InfoIcon, MapPinIcon } from '@/components/icons'
import type { OperationalSolutionRun } from '../operationalClient'
import { presentDataOrigin, type OpsTone } from './operationalLabels'

export function OpsBadge({
  tone = 'neutral',
  children,
  title,
}: {
  tone?: OpsTone
  children: ReactNode
  title?: string
}) {
  return (
    <span className="ops-badge" data-tone={tone} title={title}>
      {children}
    </span>
  )
}

export interface OpsKpiItem {
  label: string
  value: string | number
  tone?: OpsTone
  hint?: string
}

export function OpsKpiGrid({
  items,
  columns = 3,
}: {
  items: OpsKpiItem[]
  columns?: 2 | 3
}) {
  return (
    <div className="ops-kpi-grid" data-cols={columns}>
      {items.map((item) => (
        <div key={item.label} className="ops-kpi-card" data-tone={item.tone ?? 'neutral'} title={item.hint}>
          <span className="ops-kpi-label">{item.label}</span>
          <strong className="ops-kpi-value">{item.value}</strong>
        </div>
      ))}
    </div>
  )
}

export function OpsCollapsible({
  title,
  badge,
  defaultOpen = false,
  children,
}: {
  title: string
  badge?: ReactNode
  defaultOpen?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className="ops-collapsible" data-open={open || undefined}>
      <button
        type="button"
        className="ops-collapsible-trigger"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ops-collapsible-left">
          {open ? <ChevronDownIcon className="size-3.5 shrink-0" /> : <ChevronRightIcon className="size-3.5 shrink-0" />}
          <span>{title}</span>
        </span>
        {badge && <span className="ops-collapsible-badge">{badge}</span>}
      </button>
      {open && <div className="ops-collapsible-body">{children}</div>}
    </div>
  )
}

export function OpsProvenanceRow({
  methodology,
  currentRun,
  tabHistory,
  onSelectRun,
}: {
  methodology: ReactNode
  currentRun?: OperationalSolutionRun
  tabHistory: OperationalSolutionRun[]
  onSelectRun: (run: OperationalSolutionRun) => void
}) {
  const [open, setOpen] = useState(false)
  const origin = currentRun ? presentDataOrigin(currentRun.dataOrigin) : null

  return (
    <div className="ops-provenance">
      <div className="ops-provenance-bar">
        <button
          type="button"
          className="ops-provenance-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <InfoIcon className="size-3.5 shrink-0" />
          <span>Method &amp; provenance</span>
          {open ? <ChevronDownIcon className="size-3 shrink-0" /> : <ChevronRightIcon className="size-3 shrink-0" />}
        </button>
        <div className="ops-provenance-meta">
          {origin && (
            <OpsBadge tone={origin.tone} title={`Data origin: ${currentRun?.dataOrigin}`}>
              {origin.shortLabel ?? origin.label}
            </OpsBadge>
          )}
          {tabHistory.length > 1 && (
            <select
              aria-label="Run history"
              className="ops-history-select"
              value={currentRun?.id ?? ''}
              onChange={(e) => {
                const found = tabHistory.find((r) => r.id === e.target.value)
                if (found) onSelectRun(found)
              }}
            >
              {tabHistory.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.corridor} · {new Date(r.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      {open && (
        <div className="ops-provenance-body">
          <p className="ops-method-copy">{methodology}</p>
          {currentRun && (
            <div className="ops-receipt-row">
              <span>
                Origin: <strong>{origin?.label}</strong>
              </span>
              {currentRun.receiptSha256 && (
                <span title={currentRun.receiptSha256}>
                  Receipt: <code>{currentRun.receiptSha256.slice(0, 12)}</code>
                </span>
              )}
              <span>
                Run: <code>{new Date(currentRun.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</code>
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function OpsFocusBtn({
  onClick,
  label = 'Focus',
  title = 'Center map on this item',
}: {
  onClick: () => void
  label?: string
  title?: string
}) {
  return (
    <button type="button" className="ux-button ops-focus-btn" onClick={onClick} title={title} aria-label={title}>
      <MapPinIcon className="size-3 shrink-0" />
      <span>{label}</span>
    </button>
  )
}
