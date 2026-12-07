import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import './BiomeDeconstructor.css'

export interface DeconstructPlate {
  id: string
  title: string
  layer: string
  unit: string
  subtitle: string
  maskUrl: string
  precolored?: boolean
  stats?: Record<string, unknown>
}

export interface DeconstructSitingSite {
  id: string
  lon: number
  lat: number
  score: number
  elevationM: number
  slopeDeg: number
  roadDistM: number
  reasons: string[]
}

export type DeconstructLayout = 'stack' | 'cascade' | 'flat' | 'unfold'
export type DeconstructSilhouette = 'plate' | 'organic' | 'circle'
export type DeconstructTheme = 'dark' | 'blueprint' | 'atlas' | 'print'

const THEME_TINTS: Record<DeconstructTheme, string[]> = {
  dark: ['#38bdf8', '#22d3ee', '#4ade80', '#a3e635', '#fbbf24', '#f97316', '#f43f5e', '#c084fc', '#facc15'],
  blueprint: ['#60a5fa', '#93c5fd', '#bfdbfe', '#38bdf8', '#818cf8', '#e0f2fe', '#7dd3fc', '#a5b4fc', '#fde047'],
  atlas: ['#2dd4bf', '#34d399', '#86efac', '#bef264', '#fcd34d', '#fdba74', '#f87171', '#d8b4fe', '#fde047'],
  print: ['#1e3a5f', '#0f766e', '#15803d', '#4d7c0f', '#b45309', '#9a3412', '#be123c', '#6b21a8', '#854d0e'],
}

function tintMaskImage(srcUrl: string, tintHex: string, precolored?: boolean): Promise<string> {
  if (precolored) return Promise.resolve(srcUrl)
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth || 256
        canvas.height = img.naturalHeight || 256
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          resolve(srcUrl)
          return
        }
        ctx.clearRect(0, 0, canvas.width, canvas.height)
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
        ctx.globalCompositeOperation = 'source-in'
        ctx.fillStyle = tintHex
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        resolve(canvas.toDataURL('image/png'))
      } catch {
        resolve(srcUrl)
      }
    }
    img.onerror = () => resolve(srcUrl)
    img.src = srcUrl
  })
}

export function BiomeDeconstructor({
  open,
  title,
  plates,
  sitingSites = [],
  onClose,
}: {
  open: boolean
  title: string
  plates: DeconstructPlate[]
  sitingSites?: DeconstructSitingSite[]
  onClose: () => void
}) {
  const [layout, setLayout] = useState<DeconstructLayout>('stack')
  const [silhouette, setSilhouette] = useState<DeconstructSilhouette>('plate')
  const [theme, setTheme] = useState<DeconstructTheme>('dark')
  const [orbit, setOrbit] = useState({ rx: 56, rz: -28 })
  const [spinning, setSpinning] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const [selectedIdx, setSelectedIdx] = useState<number>(0)
  const [tintedUrls, setTintedUrls] = useState<Record<string, string>>({})
  const dragStart = useRef<{ x: number; y: number; rx: number; rz: number; moved: boolean } | null>(null)

  const reduceMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches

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

  useEffect(() => {
    if (!open || !plates.length) return
    let cancelled = false
    const palette = THEME_TINTS[theme]
    void Promise.all(
      plates.map(async (p, idx) => {
        const tinted = await tintMaskImage(p.maskUrl, palette[idx % palette.length], p.precolored)
        return [p.id, tinted] as const
      }),
    ).then((entries) => {
      if (!cancelled) {
        setTintedUrls(Object.fromEntries(entries))
      }
    })
    return () => {
      cancelled = true
    }
  }, [open, plates, theme])

  useEffect(() => {
    if (!open || !spinning || reduceMotion) return
    let last = performance.now()
    let raf = 0
    const step = (now: number) => {
      const dt = (now - last) / 1000
      last = now
      setOrbit((prev) => ({ ...prev, rz: prev.rz + dt * 24 }))
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [open, spinning, reduceMotion])

  const selectedPlate = useMemo(() => plates[selectedIdx] ?? plates[0], [plates, selectedIdx])

  const exportCompositePng = async () => {
    if (!plates.length) return
    const size = 512
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.fillStyle = theme === 'print' ? '#f3efe6' : '#08101c'
    ctx.fillRect(0, 0, size, size)
    for (let i = 0; i < plates.length; i++) {
      const src = tintedUrls[plates[i].id] ?? plates[i].maskUrl
      await new Promise<void>((res) => {
        const img = new Image()
        img.onload = () => {
          ctx.globalAlpha = 0.85
          ctx.drawImage(img, 0, 0, size, size)
          res()
        }
        img.onerror = () => res()
        img.src = src
      })
    }
    try {
      const url = canvas.toDataURL('image/png')
      const link = document.createElement('a')
      link.href = url
      link.download = `emad-deconstruct-${theme}.png`
      link.click()
    } catch {
      // Ignore CORS/tainted canvas export error
    }
  }

  if (!open) return null

  const gap = layout === 'flat' ? 2 : 34
  const count = plates.length
  const emptyPlates = count === 0

  const shell = (
    <div
      className="decon-shell"
      data-theme={theme}
      role="dialog"
      aria-modal="true"
      aria-label="Biome Deconstructor"
    >
      <div className="decon-bar">
        <div>
          <h2 className="text-sm font-semibold">Biome &amp; View Deconstructor — {title}</h2>
          <p className="text-xs opacity-80">
            {count} spatial strata · Drag viewport to orbit · Click any plate to inspect
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex gap-1" role="group" aria-label="Deconstructor layout">
            {(['stack', 'cascade', 'flat', 'unfold'] as const).map((m) => (
              <button
                key={m}
                type="button"
                className="ux-button text-xs"
                disabled={emptyPlates}
                data-primary={layout === m ? 'true' : undefined}
                onClick={() => setLayout(m)}
              >
                {m === 'stack' ? '3D Stack' : m === 'cascade' ? 'Cascade' : m === 'flat' ? 'Flat' : 'Unfold Grid'}
              </button>
            ))}
          </div>

          <select
            aria-label="Plate silhouette"
            className="atlas-field mt-0 w-auto text-xs"
            disabled={emptyPlates}
            value={silhouette}
            onChange={(e) => setSilhouette(e.target.value as DeconstructSilhouette)}
          >
            <option value="plate">Plate square</option>
            <option value="organic">Organic mask</option>
            <option value="circle">Circle cut</option>
          </select>

          <select
            aria-label="Deconstructor theme"
            className="atlas-field mt-0 w-auto text-xs"
            value={theme}
            onChange={(e) => setTheme(e.target.value as DeconstructTheme)}
          >
            <option value="dark">Tactical Dark</option>
            <option value="blueprint">Blueprint</option>
            <option value="atlas">Atlas</option>
            <option value="print">Print Ink</option>
          </select>

          <button
            type="button"
            className="ux-button text-xs"
            disabled={emptyPlates || reduceMotion}
            aria-pressed={spinning && !reduceMotion}
            title={reduceMotion ? 'Spin disabled when reduced motion is preferred' : undefined}
            onClick={() => setSpinning((v) => !v)}
          >
            {spinning && !reduceMotion ? 'Stop spin' : '360° Spin'}
          </button>

          <button
            type="button"
            className="ux-button text-xs"
            disabled={emptyPlates}
            onClick={() => {
              setSpinning(false)
              setOrbit({ rx: 56, rz: -28 })
            }}
          >
            Reset angle
          </button>

          <button
            type="button"
            className="ux-button text-xs"
            disabled={emptyPlates}
            onClick={() => void exportCompositePng()}
          >
            Export PNG
          </button>

          <button type="button" className="ux-button text-xs" onClick={onClose}>
            Close
          </button>
        </div>
      </div>

      <div className="decon-body">
        <div
          className="decon-stage"
          onPointerDown={(e) => {
            if (layout === 'unfold' || emptyPlates) return
            dragStart.current = { x: e.clientX, y: e.clientY, rx: orbit.rx, rz: orbit.rz, moved: false }
            setDragging(true)
            e.currentTarget.setPointerCapture?.(e.pointerId)
          }}
          onPointerMove={(e) => {
            if (!dragStart.current) return
            const dx = e.clientX - dragStart.current.x
            const dy = e.clientY - dragStart.current.y
            if (Math.hypot(dx, dy) > 6) {
              dragStart.current.moved = true
            }
            setOrbit({
              rx: Math.max(12, Math.min(82, dragStart.current.rx - dy * 0.25)),
              rz: dragStart.current.rz + dx * 0.35,
            })
          }}
          onPointerUp={(e) => {
            e.currentTarget.releasePointerCapture?.(e.pointerId)
            dragStart.current = null
            setDragging(false)
          }}
          onPointerCancel={() => {
            dragStart.current = null
            setDragging(false)
          }}
        >
          {emptyPlates ? (
            <div className="p-6 text-center text-sm opacity-80">
              No spatial strata captured for the current viewport. Zoom in or enable at least one map layer before deconstructing.
            </div>
          ) : layout === 'unfold' ? (
            <div className="decon-grid">
              {plates.map((plate, idx) => (
                <button
                  key={plate.id}
                  type="button"
                  className="decon-card"
                  data-selected={selectedIdx === idx}
                  onClick={() => setSelectedIdx(idx)}
                >
                  <div className="mb-2 font-mono text-xs font-semibold">
                    {plate.id} · {plate.title}
                  </div>
                  <img
                    src={tintedUrls[plate.id] ?? plate.maskUrl}
                    alt={plate.title}
                    className="h-36 w-full rounded object-cover"
                  />
                  <p className="mt-2 text-xs opacity-75">{plate.subtitle}</p>
                </button>
              ))}
            </div>
          ) : (
            <div
              className="decon-stack"
              data-interacting={dragging || spinning ? 'true' : undefined}
              style={{
                transform: `rotateX(${orbit.rx}deg) rotateZ(${orbit.rz}deg)`,
              }}
            >
              {plates.map((plate, idx) => {
                const centerOffset = idx - (count - 1) / 2
                const hoverLift = hoveredIdx === idx ? 0.9 * gap : 0
                const tz = centerOffset * gap + hoverLift
                const cascadeX = layout === 'cascade' ? centerOffset * 38 : 0
                const cascadeY = layout === 'cascade' ? centerOffset * -22 : 0
                const dimmed = hoveredIdx !== null && hoveredIdx !== idx
                return (
                  <div
                    key={plate.id}
                    role="button"
                    tabIndex={0}
                    aria-pressed={selectedIdx === idx}
                    className="decon-plate"
                    data-dim={dimmed}
                    data-selected={selectedIdx === idx}
                    data-silhouette={silhouette}
                    style={{
                      transform: `translate3d(${cascadeX}px, ${cascadeY}px, ${tz}px)`,
                    }}
                    onMouseEnter={() => setHoveredIdx(idx)}
                    onMouseLeave={() => setHoveredIdx(null)}
                    onClick={() => {
                      if (!dragStart.current?.moved) setSelectedIdx(idx)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setSelectedIdx(idx)
                      }
                    }}
                  >
                    <img
                      src={tintedUrls[plate.id] ?? plate.maskUrl}
                      alt={plate.title}
                      className="decon-plate-media"
                      draggable={false}
                    />
                    <span
                      className="decon-plate-tag"
                      style={{ transform: `rotateZ(${-orbit.rz}deg)` }}
                    >
                      {plate.id} · {plate.title}
                    </span>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <aside className="decon-sidebar" aria-label="Plate details">
          {selectedPlate ? (
            <div className="space-y-2">
              <div className="text-xs font-semibold uppercase tracking-wide opacity-70">
                Selected stratum ({selectedPlate.id})
              </div>
              <h3 className="text-sm font-semibold">{selectedPlate.title}</h3>
              <p className="opacity-80">{selectedPlate.subtitle}</p>
              <div className="font-mono text-xs opacity-80">
                Layer: {selectedPlate.layer} · Unit: {selectedPlate.unit}
              </div>
              {selectedPlate.stats && Object.keys(selectedPlate.stats).length > 0 && (
                <dl className="space-y-1 rounded border border-slate-500/30 p-2">
                  {Object.entries(selectedPlate.stats).map(([k, v]) => (
                    <div key={k} className="flex justify-between gap-2 font-mono text-xs">
                      <dt className="opacity-70">{k}</dt>
                      <dd>{String(v)}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          ) : null}

          {sitingSites.length > 0 && (
            <div className="space-y-2 border-t border-slate-500/30 pt-3">
              <h4 className="text-xs font-semibold uppercase tracking-wide opacity-75">
                Hex Siting Candidates (0–100)
              </h4>
              <ul className="space-y-2">
                {sitingSites.map((s) => (
                  <li key={s.id} className="rounded border border-slate-500/30 p-2">
                    <div className="flex items-center justify-between font-mono text-xs font-semibold">
                      <span>{s.id}</span>
                      <span>{s.score.toFixed(1)} / 100</span>
                    </div>
                    <div className="mt-1 font-mono text-xs opacity-75">
                      {s.lat.toFixed(4)}°, {s.lon.toFixed(4)}° · {s.elevationM} m · {s.slopeDeg}° slope
                    </div>
                    <p className="mt-1 text-xs opacity-80">{s.reasons.join(' · ')}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </aside>
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(shell, document.body) : shell
}
