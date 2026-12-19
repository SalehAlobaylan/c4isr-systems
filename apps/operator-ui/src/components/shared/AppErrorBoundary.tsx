import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'

import { AlertTriangleIcon, ArrowLeftIcon, RefreshIcon } from '@/components/icons'

interface ErrorBoundaryState {
  error: Error | null
}

/**
 * Top-level error boundary so unexpected render failures in WebGL/3D or data
 * panels offer an immediate recovery path instead of a blank screen.
 */
export class AppErrorBoundary extends Component<
  { children: ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[EMAD] Unhandled UI error:', error, info.componentStack)
  }

  render() {
    if (!this.state.error) return this.props.children

    const message = this.state.error.message || 'An unexpected interface error occurred.'
    return (
      <main className="aegis-main workspace-entry" role="alert">
        <section className="workspace-entry-card space-y-4">
          <div className="flex items-center gap-2.5 text-[color:var(--emad-status-critical)]">
            <AlertTriangleIcon className="size-5 shrink-0" />
            <h1 className="!mb-0 !text-base !tracking-normal">View could not be rendered</h1>
          </div>
          <p className="!my-0">
            This screen encountered an unexpected error. Your workspace data is safe; reload this
            view or return to the map to continue.
          </p>
          <details className="rounded border border-edge bg-canvas px-3 py-2 text-xs text-ink-muted">
            <summary className="cursor-pointer font-medium text-ink">Technical details</summary>
            <p className="mt-2 font-mono break-words">{message}</p>
          </details>
          <div className="flex flex-wrap gap-2 pt-1">
            <button
              type="button"
              className="ux-button inline-flex items-center gap-1.5"
              data-primary
              onClick={() => this.setState({ error: null })}
            >
              <RefreshIcon className="size-3.5" />
              Try again
            </button>
            <button
              type="button"
              className="ux-button inline-flex items-center gap-1.5"
              onClick={() => window.location.assign('/map')}
            >
              <ArrowLeftIcon className="size-3.5" />
              Return to Map
            </button>
          </div>
        </section>
      </main>
    )
  }
}

export function RouteErrorFallback({
  error,
  reset,
}: {
  error: unknown
  reset?: () => void
}) {
  const message =
    error instanceof Error ? error.message : 'An unexpected error occurred while loading this route.'

  return (
    <div className="workspace-entry" role="alert">
      <section className="workspace-entry-card space-y-4">
        <div className="flex items-center gap-2.5 text-[color:var(--emad-status-critical)]">
          <AlertTriangleIcon className="size-5 shrink-0" />
          <h2 className="!mb-0 !text-lg">Something went wrong on this view</h2>
        </div>
        <p className="!my-0">
          Reload the view to retry, or return to the map while keeping your current session active.
        </p>
        <details className="rounded border border-edge bg-canvas px-3 py-2 text-xs text-ink-muted">
          <summary className="cursor-pointer font-medium text-ink">Technical details</summary>
          <p className="mt-2 font-mono break-words">{message}</p>
        </details>
        <div className="flex flex-wrap gap-2 pt-1">
          {reset && (
            <button
              type="button"
              className="ux-button inline-flex items-center gap-1.5"
              data-primary
              onClick={() => reset()}
            >
              <RefreshIcon className="size-3.5" />
              Reload view
            </button>
          )}
          <Link to="/map" className="ux-button inline-flex items-center gap-1.5">
            <ArrowLeftIcon className="size-3.5" />
            Return to Map
          </Link>
        </div>
      </section>
    </div>
  )
}

export function NotFoundPage() {
  return (
    <div className="workspace-entry">
      <section className="workspace-entry-card space-y-4">
        <p className="ux-kicker !mb-0">404 · Page not found</p>
        <h2 className="!mb-0 !text-xl">This workspace route does not exist</h2>
        <p className="!my-0">
          The link may be outdated or outside your current workspace profile. Return to the map or
          choose an authorized workspace from the header.
        </p>
        <div className="flex flex-wrap gap-2 pt-1">
          <Link to="/map" className="ux-button inline-flex items-center gap-1.5" data-primary>
            <ArrowLeftIcon className="size-3.5" />
            Return to Map
          </Link>
          <Link to="/" className="ux-button">
            Workspace Home
          </Link>
        </div>
      </section>
    </div>
  )
}
