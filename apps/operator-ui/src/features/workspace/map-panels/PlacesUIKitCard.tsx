import { useEffect, useRef, useState } from 'react'
import type { SourceLink } from './googleContextClient'

interface PlacesUIKitCardProps {
  /** Must be true before any Google Maps JS script may ever be lazy-loaded. */
  enabled: boolean
  /** Optional browser Maps JS key for live Places UI Kit web component rendering. */
  mapsJsApiKey?: string
  /** Transient 10-minute agentic data visualization token ($0 Places UI Kit billing). */
  contentToken?: string
  /** Optional permanent Google place_id to render on demand via Places UI Kit. */
  placeId?: string
  /** Mandatory clickable Google Maps source links immediately following Grounded Output. */
  sourceLinks: SourceLink[]
}

let mapsScriptPromise: Promise<void> | null = null

export function isSafeHttpsUrl(raw?: string): boolean {
  if (!raw) return false
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && Boolean(u.hostname)
  } catch {
    return false
  }
}

function loadGooglePlacesUIKit(apiKey: string): Promise<void> {
  if (mapsScriptPromise) return mapsScriptPromise
  mapsScriptPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-emad-google-uikit="true"]')
    if (existing) {
      resolve()
      return
    }
    const script = document.createElement('script')
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&libraries=places&v=beta`
    script.async = true
    script.defer = true
    script.dataset.emadGoogleUikit = 'true'
    script.onload = () => resolve()
    script.onerror = () => {
      // Clear cached promise so transient network errors do not permanently block retries.
      mapsScriptPromise = null
      script.remove()
      reject(new Error('Failed to load Google Places UI Kit'))
    }
    document.head.appendChild(script)
  })
  return mapsScriptPromise
}

/**
 * Renders official Google Places UI Kit elements alongside EMAD's MapLibre canvas
 * under Google Maps Platform Service Specific Terms Clause 16.1, strictly lazy-loaded
 * only when enabled + opened, with mandatory "Google Maps" (translate="no") attribution.
 */
export function PlacesUIKitCard({
  enabled,
  mapsJsApiKey,
  contentToken,
  placeId,
  sourceLinks,
}: PlacesUIKitCardProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [kitReady, setKitReady] = useState(false)

  useEffect(() => {
    // Zero external network calls unless explicitly enabled with a live Maps JS key.
    if (!enabled || !mapsJsApiKey || (!contentToken && !placeId)) {
      return
    }
    let cancelled = false
    void loadGooglePlacesUIKit(mapsJsApiKey)
      .then(() => {
        if (cancelled || !hostRef.current) return
        setKitReady(true)
        const container = hostRef.current
        container.innerHTML = ''
        if (contentToken) {
          const el = document.createElement('gmp-place-details-compact')
          el.setAttribute('content-token', contentToken)
          container.appendChild(el)
        } else if (placeId) {
          const el = document.createElement('gmp-place-details-compact')
          el.setAttribute('place', placeId)
          container.appendChild(el)
        }
      })
      .catch(() => {
        if (!cancelled) setKitReady(false)
      })
    return () => {
      cancelled = true
    }
  }, [enabled, mapsJsApiKey, contentToken, placeId])

  const safeLinks = sourceLinks.filter((link) => isSafeHttpsUrl(link.placeUrl))

  return (
    <div
      className="mt-2 rounded border border-[var(--emad-border-subtle)] bg-[var(--emad-surface-inset)] p-2.5 text-xs"
      data-testid="places-uikit-card"
    >
      {kitReady && (
        <div ref={hostRef} className="mb-2" aria-label="Google Places UI Kit details" />
      )}

      {/* Mandatory Google Maps attribution bar immediately following Grounded Output */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--emad-border-subtle)] pt-2"
        data-testid="google-maps-attribution"
      >
        <span
          translate="no"
          style={{
            fontFamily: 'Roboto, sans-serif',
            fontWeight: 400,
            fontSize: '13px',
            lineHeight: '18px',
            whiteSpace: 'nowrap',
            backgroundColor: '#1F1F1F',
            color: '#FFFFFF',
            padding: '1px 6px',
            borderRadius: '3px',
          }}
        >
          Google Maps
        </span>
        {contentToken && (
          <span className="text-[11px] text-[var(--emad-text-secondary)]">
            Places UI Kit token active (10m · $0 UI)
          </span>
        )}
      </div>

      {safeLinks.length > 0 && (
        <ul className="mt-2 space-y-1" aria-label="Google Maps source links">
          {safeLinks.map((link, idx) => (
            <li key={`${link.placeId ?? link.placeUrl}-${idx}`} className="flex flex-wrap items-center gap-2">
              <a
                href={link.placeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="underline text-[var(--emad-link)] hover:opacity-80"
              >
                {link.title || link.placeId || 'View on Google Maps'}
              </a>
              {isSafeHttpsUrl(link.reviewsUrl) && (
                <a
                  href={link.reviewsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[11px] underline text-[var(--emad-text-secondary)] hover:opacity-80"
                >
                  Reviews
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
