import { Component, useEffect, useState, type InputHTMLAttributes, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { ExternalLinkIcon, RefreshIcon } from '@/components/icons'

export const UNIFIED_SIM_HUB_ADDR = '127.0.0.1:8765'
export const UNIFIED_SIM_HUB_CMD = 'task dev:sim-hub'

/** Canonical palette shared across 2D legends, badges, and placement buttons. */
export const SIM_LEGEND_COLORS = {
  radar: '#0ea5e9',
  acoustic: '#a855f7',
  rf_df: '#f59e0b',
  eo_ir: '#10b981',
  jammer: '#f43f5e',
  launcher: '#34d399',
  protected: '#ec4899',
  threat: '#f43f5e',
  tier1_sam: '#0ea5e9',
  tier2_shorad: '#10b981',
  tier3_point_defense: '#f59e0b',
} as const

/**
 * Opens the 3D viewer in a new tab after a run job has been created.
 * Returns true if the browser allowed the tab, or false if popup-blocked
 * so the caller can display a direct fallback link.
 */
export function openSimViewerTab(url: string): boolean {
  try {
    const opened = window.open(url, '_blank', 'noopener,noreferrer')
    return opened !== null
  } catch {
    return false
  }
}

const SHARED_SIM_ENV_KEY = 'emad.sim.shared.env.v1'
const SHARED_SIM_WORLD_KEY = 'emad.sim.shared.world.v1'
const PENDING_NET_IMPORT_KEY = 'emad.sim.pending.network.v1'

export interface PendingNetworkImport {
  layoutId: string
  name: string
  environmentId: string
}

export function loadSharedSimEnvironmentId(): string | null {
  try {
    return sessionStorage.getItem(SHARED_SIM_ENV_KEY)
  } catch {
    return null
  }
}

export function saveSharedSimEnvironmentId(envId: string): void {
  try {
    sessionStorage.setItem(SHARED_SIM_ENV_KEY, envId)
  } catch {
    // Ignore storage quota errors
  }
}

export function loadSharedWorldContext<T>(fallback: T): T {
  try {
    const raw = sessionStorage.getItem(SHARED_SIM_WORLD_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return { ...fallback, ...parsed }
  } catch {
    return fallback
  }
}

export function saveSharedWorldContext(wc: unknown): void {
  try {
    sessionStorage.setItem(SHARED_SIM_WORLD_KEY, JSON.stringify(wc))
  } catch {
    // Ignore storage quota errors
  }
}

export function setPendingNetworkImport(item: PendingNetworkImport): void {
  try {
    sessionStorage.setItem(PENDING_NET_IMPORT_KEY, JSON.stringify(item))
  } catch {
    // Ignore storage quota errors
  }
}

export function consumePendingNetworkImport(): PendingNetworkImport | null {
  try {
    const raw = sessionStorage.getItem(PENDING_NET_IMPORT_KEY)
    if (!raw) return null
    sessionStorage.removeItem(PENDING_NET_IMPORT_KEY)
    const parsed = JSON.parse(raw) as Partial<PendingNetworkImport>
    if (parsed && typeof parsed.layoutId === 'string' && typeof parsed.environmentId === 'string') {
      return {
        layoutId: parsed.layoutId,
        name: typeof parsed.name === 'string' ? parsed.name : parsed.layoutId,
        environmentId: parsed.environmentId,
      }
    }
    return null
  } catch {
    return null
  }
}

interface SimPanelErrorBoundaryProps {
  panelName: string
  children: ReactNode
}

interface SimPanelErrorBoundaryState {
  error: Error | null
}

/** Isolates runtime or schema errors inside a simulation drawer panel so the map stays usable. */
export class SimPanelErrorBoundary extends Component<
  SimPanelErrorBoundaryProps,
  SimPanelErrorBoundaryState
> {
  state: SimPanelErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): SimPanelErrorBoundaryState {
    return { error }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="map-drawer-pane">
          <div className="map-card space-y-2" role="alert">
            <div className="map-panel-section-head">
              <h3>{this.props.panelName} unavailable</h3>
            </div>
            <p className="ux-notice text-xs">
              This panel encountered an unexpected data shape or rendering error:{' '}
              <code>{this.state.error.message}</code>
            </p>
            <button
              type="button"
              className="ux-button sim-action-btn"
              data-primary="true"
              onClick={() => this.setState({ error: null })}
            >
              Retry panel
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

interface NumericInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange'> {
  value: number
  onCommit: (next: number) => void
  min?: number
  max?: number
  integer?: boolean
}

/**
 * Buffered numeric input that allows clearing and editing mid-keystroke without
 * immediately snapping back to a fallback value. Commits valid numbers on change
 * and clamps/restores on blur.
 */
export function NumericInput({
  value,
  onCommit,
  min,
  max,
  integer = false,
  className = 'atlas-field font-mono',
  onBlur,
  ...rest
}: NumericInputProps) {
  const [text, setText] = useState(() => (Number.isFinite(value) ? String(value) : ''))
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    if (!focused) {
      setText(Number.isFinite(value) ? String(value) : '')
    }
  }, [value, focused])

  const clamp = (n: number) => {
    let out = integer ? Math.round(n) : n
    if (min != null && out < min) out = min
    if (max != null && out > max) out = max
    return out
  }

  return (
    <input
      {...rest}
      type="text"
      inputMode={integer ? 'numeric' : 'decimal'}
      className={className}
      value={text}
      onFocus={(e) => {
        setFocused(true)
        rest.onFocus?.(e)
      }}
      onChange={(e) => {
        const raw = e.target.value
        setText(raw)
        const trimmed = raw.trim()
        if (trimmed === '' || trimmed === '-' || trimmed === '.' || trimmed === '-.') return
        const parsed = Number(trimmed)
        if (Number.isFinite(parsed)) {
          onCommit(clamp(parsed))
        }
      }}
      onBlur={(e) => {
        setFocused(false)
        const trimmed = text.trim()
        const parsed = trimmed === '' ? Number.NaN : Number(trimmed)
        if (Number.isFinite(parsed)) {
          const clamped = clamp(parsed)
          onCommit(clamped)
          setText(String(clamped))
        } else {
          setText(Number.isFinite(value) ? String(value) : '')
        }
        onBlur?.(e)
      }}
    />
  )
}

interface SimServiceStatusProps {
  title: string
  readyLabel: string
  versionLabel?: string
  viewerHref?: string
  showAssetsLink?: boolean
  loading: boolean
  startingService: boolean
  connected: boolean
  error?: string
  refreshAriaLabel: string
  onRefresh: () => void
  onStartService: () => void
  onRetryConnection: () => void
  warningBanner?: ReactNode
}

/** Unified service header & offline recovery card shared by all 4 simulation panels. */
export function SimServiceStatus({
  title,
  readyLabel,
  versionLabel,
  viewerHref,
  showAssetsLink = false,
  loading,
  startingService,
  connected,
  error,
  refreshAriaLabel,
  onRefresh,
  onStartService,
  onRetryConnection,
  warningBanner,
}: SimServiceStatusProps) {
  return (
    <>
      <div className="map-panel-section-head">
        <h3>{title}</h3>
        <button
          type="button"
          className="ux-button sim-icon-btn"
          onClick={onRefresh}
          disabled={loading}
          aria-label={refreshAriaLabel}
          title={refreshAriaLabel}
        >
          <RefreshIcon className="size-3.5" />
        </button>
      </div>

      {connected ? (
        <div className="space-y-1.5">
          <div className="sim-status-row">
            <p className="ux-muted sim-status-meta" role="status">
              <strong>{readyLabel}</strong>
              {versionLabel ? (
                <>
                  {' '}
                  · <code>{versionLabel}</code>
                </>
              ) : null}
            </p>
            <div className="sim-inline-actions">
              {showAssetsLink && (
                <Link
                  className="ux-button sim-action-btn"
                  to="/simulation-assets"
                  title="Browse 3D simulation assets"
                >
                  3D Assets
                </Link>
              )}
              {viewerHref && (
                <a
                  className="ux-button sim-action-btn"
                  href={viewerHref}
                  target="_blank"
                  rel="noreferrer"
                >
                  <span>Open 3D</span>
                  <ExternalLinkIcon className="size-3" />
                </a>
              )}
            </div>
          </div>
          {warningBanner}
        </div>
      ) : startingService || loading ? (
        <p className="ux-muted" role="status">
          Starting unified Simulation Hub on <code>{UNIFIED_SIM_HUB_ADDR}</code>…
        </p>
      ) : (
        <div className="ux-notice space-y-2" role="alert">
          <p>
            <strong>Simulation Hub is offline.</strong>
          </p>
          {error && <p className="text-xs">{error}</p>}
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              className="ux-button sim-action-btn"
              data-primary="true"
              disabled={startingService}
              onClick={onStartService}
            >
              Start Simulation Hub
            </button>
            <button
              type="button"
              className="ux-button sim-action-btn"
              onClick={onRetryConnection}
            >
              Retry
            </button>
          </div>
          <p className="text-xs ux-muted">
            Manual start: <code>{UNIFIED_SIM_HUB_CMD}</code> ({UNIFIED_SIM_HUB_ADDR})
          </p>
        </div>
      )}
    </>
  )
}
