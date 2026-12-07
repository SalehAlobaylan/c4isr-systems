import { useEffect, useRef, useState } from 'react'
import type { Map as LibreMap } from 'maplibre-gl'
import {
  isAirgapSafeMediaUrl,
  selectVisiblePreviewTiles,
  type SensorMediaFeed,
} from '@/lib/sensorMedia'
import {
  MultiFrameTracker,
  detectLumaHotspots,
  type TrackSummary,
} from '@/workers/sensorTrack.worker'

interface SensorVideoPreviewsProps {
  map: LibreMap | null
  feeds: readonly SensorMediaFeed[]
}

const TILE_WIDTH = 176
const TILE_HEIGHT = 99

function isLikelyVideoStream(url: string): boolean {
  const lower = url.toLowerCase()
  return (
    lower.endsWith('.mp4') ||
    lower.endsWith('.webm') ||
    lower.endsWith('.m3u8') ||
    lower.startsWith('blob:') ||
    lower.startsWith('data:video/')
  )
}

export function SensorVideoPreviews({ map, feeds }: SensorVideoPreviewsProps) {
  const [visibleFeeds, setVisibleFeeds] = useState<SensorMediaFeed[]>([])
  const [pinnedFeedId, setPinnedFeedId] = useState<string | null>(null)
  const [trackCounts, setTrackCounts] = useState<Record<string, number>>({})
  const [failedStream, setFailedStream] = useState<Record<string, boolean>>({})
  const [failedSnapshot, setFailedSnapshot] = useState<Record<string, boolean>>({})
  const tileRefs = useRef(new Map<string, HTMLDivElement>())
  const workerRef = useRef<Worker | null>(null)
  const fallbackTrackers = useRef(new Map<string, MultiFrameTracker>())
  const fallbackPrevLuma = useRef(new Map<string, Uint8ClampedArray>())
  const visibleRef = useRef<SensorMediaFeed[]>([])
  visibleRef.current = visibleFeeds
  const hasFeeds = feeds.length > 0

  useEffect(() => {
    if (!hasFeeds || typeof Worker === 'undefined') return
    try {
      const worker = new Worker(new URL('../../workers/sensorTrack.worker.ts', import.meta.url), {
        type: 'module',
      })
      worker.onmessage = (event: MessageEvent<{ feedId: string; summary: TrackSummary }>) => {
        const { feedId, summary } = event.data
        setTrackCounts((prev) =>
          prev[feedId] === summary.confirmedCount
            ? prev
            : { ...prev, [feedId]: summary.confirmedCount },
        )
      }
      worker.onerror = () => {
        worker.terminate()
        if (workerRef.current === worker) workerRef.current = null
      }
      workerRef.current = worker
    } catch {
      workerRef.current = null
    }
    return () => {
      workerRef.current?.terminate()
      workerRef.current = null
    }
  }, [hasFeeds])

  useEffect(() => {
    if (!pinnedFeedId) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setPinnedFeedId(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [pinnedFeedId])

  useEffect(() => {
    if (!map) return
    let rafId = 0
    const reposition = () => {
      for (const feed of visibleRef.current) {
        const el = tileRefs.current.get(feed.id)
        if (!el) continue
        const pt = map.project([feed.lng, feed.lat])
        const x = Math.round(pt.x - TILE_WIDTH * 0.5)
        const y = Math.round(pt.y - TILE_HEIGHT - 16)
        el.style.transform = `translate3d(${x}px, ${y}px, 0)`
      }
    }

    const syncVisible = () => {
      const b = map.getBounds()
      const c = map.getCenter()
      const next = selectVisiblePreviewTiles(
        feeds,
        [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()],
        map.getZoom(),
        [c.lng, c.lat],
      )
      setVisibleFeeds(next)
      visibleRef.current = next
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(reposition)
    }

    syncVisible()
    map.on('move', reposition)
    map.on('resize', reposition)
    map.on('moveend', syncVisible)
    return () => {
      if (rafId) cancelAnimationFrame(rafId)
      map.off('move', reposition)
      map.off('resize', reposition)
      map.off('moveend', syncVisible)
    }
  }, [map, feeds])

  useEffect(() => {
    if (!visibleFeeds.length) return
    const offscreen = document.createElement('canvas')
    offscreen.width = 64
    offscreen.height = 36
    const ctx = offscreen.getContext('2d', { willReadFrequently: true })
    if (!ctx) return

    const timer = window.setInterval(() => {
      for (const feed of visibleRef.current) {
        const container = tileRefs.current.get(feed.id)
        const video = container?.querySelector('video')
        if (!video || video.readyState < 2) continue
        try {
          ctx.drawImage(video, 0, 0, offscreen.width, offscreen.height)
          const rgba = ctx.getImageData(0, 0, offscreen.width, offscreen.height).data
          const luma = new Uint8ClampedArray(offscreen.width * offscreen.height)
          for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
            luma[i] = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2])
          }
          if (workerRef.current) {
            workerRef.current.postMessage(
              {
                kind: 'frame',
                feedId: feed.id,
                width: offscreen.width,
                height: offscreen.height,
                luma,
              },
              [luma.buffer],
            )
          } else {
            let tr = fallbackTrackers.current.get(feed.id)
            if (!tr) {
              tr = new MultiFrameTracker()
              fallbackTrackers.current.set(feed.id, tr)
            }
            const prev = fallbackPrevLuma.current.get(feed.id) ?? null
            const detections = detectLumaHotspots(luma, prev, offscreen.width, offscreen.height)
            fallbackPrevLuma.current.set(feed.id, luma)
            const summary = tr.update(detections)
            setTrackCounts((prevCounts) =>
              prevCounts[feed.id] === summary.confirmedCount
                ? prevCounts
                : { ...prevCounts, [feed.id]: summary.confirmedCount },
            )
          }
        } catch {
          // Skip tainted canvas frames gracefully
        }
      }
    }, 600)

    return () => window.clearInterval(timer)
  }, [visibleFeeds.length])

  if (!visibleFeeds.length && !pinnedFeedId) return null

  const pinnedFeed = pinnedFeedId ? feeds.find((f) => f.id === pinnedFeedId) ?? null : null

  const resolveMediaForFeed = (feed: SensorMediaFeed): { src: string; mode: 'video' | 'image' | 'none' } => {
    if (!failedStream[feed.id] && isAirgapSafeMediaUrl(feed.streamUrl)) {
      return {
        src: feed.streamUrl,
        mode: isLikelyVideoStream(feed.streamUrl) ? 'video' : 'image',
      }
    }
    if (!failedSnapshot[feed.id] && feed.snapshotUrl && isAirgapSafeMediaUrl(feed.snapshotUrl)) {
      return { src: feed.snapshotUrl, mode: 'image' }
    }
    return { src: '', mode: 'none' }
  }

  const handleMediaError = (feedId: string, usedStream: boolean) => {
    if (usedStream) setFailedStream((prev) => ({ ...prev, [feedId]: true }))
    else setFailedSnapshot((prev) => ({ ...prev, [feedId]: true }))
  }

  return (
    <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden" aria-label="Floating sensor previews">
      {visibleFeeds.map((feed) => {
        const resolved = resolveMediaForFeed(feed)
        const usingStream = !failedStream[feed.id] && resolved.src === feed.streamUrl
        const trackCount = trackCounts[feed.id] ?? 0
        return (
          <div
            key={feed.id}
            ref={(el) => {
              if (el) tileRefs.current.set(feed.id, el)
              else tileRefs.current.delete(feed.id)
            }}
            style={{ width: `${TILE_WIDTH}px`, height: `${TILE_HEIGHT}px`, left: 0, top: 0 }}
            className="pointer-events-auto absolute overflow-hidden rounded border border-[var(--emad-border-control)] bg-slate-950/90 shadow-lg"
          >
            <button
              type="button"
              className="relative block h-full w-full text-left"
              onClick={() => setPinnedFeedId(feed.id)}
              aria-label={`Inspect sensor feed ${feed.label}`}
            >
              {resolved.mode === 'video' ? (
                <video
                  src={resolved.src}
                  autoPlay
                  muted
                  loop
                  playsInline
                  className="h-full w-full object-cover"
                  onError={() => handleMediaError(feed.id, usingStream)}
                />
              ) : resolved.mode === 'image' ? (
                <img
                  src={resolved.src}
                  alt={feed.label}
                  className="h-full w-full object-cover"
                  onError={() => handleMediaError(feed.id, usingStream)}
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center bg-slate-900 px-2 text-xs text-slate-200">
                  {feed.kind.toUpperCase()} link ready
                </div>
              )}
              <div className="absolute inset-x-0 bottom-0 flex items-center justify-between bg-slate-950/80 px-1.5 py-0.5 text-xs text-slate-100">
                <span className="truncate font-medium">{feed.label}</span>
                {trackCount > 0 && <span className="ml-1 shrink-0 font-mono">T:{trackCount}</span>}
              </div>
            </button>
          </div>
        )
      })}

      {pinnedFeed && (() => {
        const pinnedMedia = resolveMediaForFeed(pinnedFeed)
        const usingStream = !failedStream[pinnedFeed.id] && pinnedMedia.src === pinnedFeed.streamUrl
        return (
          <aside
            className="pointer-events-auto fixed right-4 top-16 z-30 w-96 max-w-[calc(100vw-2rem)] rounded-md border border-[var(--emad-border-control)] bg-[var(--emad-surface-overlay)] p-3 text-xs text-[var(--emad-text-primary)] shadow-2xl backdrop-blur"
            aria-label="Pinned Sensor Preview"
          >
            <div className="flex items-center justify-between border-b border-[var(--emad-border-subtle)] pb-2">
              <strong className="text-xs font-semibold">
                {pinnedFeed.label} · {pinnedFeed.kind.toUpperCase()}
              </strong>
              <button type="button" className="ux-button text-xs" onClick={() => setPinnedFeedId(null)}>
                Close
              </button>
            </div>
            <div className="mt-2 aspect-video w-full overflow-hidden rounded bg-slate-950">
              {pinnedMedia.mode === 'video' ? (
                <video
                  src={pinnedMedia.src}
                  autoPlay
                  muted
                  loop
                  controls
                  playsInline
                  className="h-full w-full object-cover"
                  onError={() => handleMediaError(pinnedFeed.id, usingStream)}
                />
              ) : pinnedMedia.mode === 'image' ? (
                <img
                  src={pinnedMedia.src}
                  alt={pinnedFeed.label}
                  className="h-full w-full object-cover"
                  onError={() => handleMediaError(pinnedFeed.id, usingStream)}
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center text-xs text-slate-200">
                  {pinnedFeed.kind.toUpperCase()} feed unavailable offline
                </div>
              )}
            </div>
            <div className="mt-2 flex flex-wrap gap-3 font-mono text-xs text-[var(--emad-text-secondary)]">
              <span>
                {pinnedFeed.lat.toFixed(4)}, {pinnedFeed.lng.toFixed(4)}
              </span>
              {pinnedFeed.bearingDeg != null && <span>BRG {Math.round(pinnedFeed.bearingDeg)}°</span>}
              {pinnedFeed.fovDeg != null && <span>FOV {Math.round(pinnedFeed.fovDeg)}°</span>}
              <span>Tracks {trackCounts[pinnedFeed.id] ?? 0}</span>
            </div>
          </aside>
        )
      })()}
    </div>
  )
}
