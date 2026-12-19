import { useEffect, useRef, useState } from 'react'
import {
  ActivityIcon,
  BoxIcon,
  LayersIcon,
  MapIcon,
  TargetIcon,
} from '@/components/icons'

export type AtlasBasemapMode = 'streets' | 'quiet' | 'reference' | 'tactical-dark'

interface MapLensDockProps {
  visible: boolean
  basemap: AtlasBasemapMode
  localBasemapOnly: boolean
  onBasemapChange: (next: AtlasBasemapMode) => void
  isoExposureActive: boolean
  probePinned: boolean
  onToggleIsoExposure: () => void
  outageGraphActive: boolean
  severedCount: number
  onToggleOutageGraph: () => void
  onOpenAoiCutout: () => void
  onOpenDeconstruct: () => void
  deconstructBusy?: boolean
  compactOffsetForPeek?: boolean
}

const BASEMAP_OPTIONS: Array<{
  id: AtlasBasemapMode
  shortLabel: string
  label: string
  requiresOnline?: boolean
}> = [
  { id: 'tactical-dark', shortLabel: 'Dark', label: 'Tactical Dark (offline)' },
  { id: 'quiet', shortLabel: 'Quiet', label: 'Quiet streets', requiresOnline: true },
  { id: 'streets', shortLabel: 'Streets', label: 'Streets & labels', requiresOnline: true },
  { id: 'reference', shortLabel: 'Ref', label: 'Retained reference only' },
]

export function MapLensDock({
  visible,
  basemap,
  localBasemapOnly,
  onBasemapChange,
  isoExposureActive,
  probePinned,
  onToggleIsoExposure,
  outageGraphActive,
  severedCount,
  onToggleOutageGraph,
  onOpenAoiCutout,
  onOpenDeconstruct,
  deconstructBusy = false,
  compactOffsetForPeek = false,
}: MapLensDockProps) {
  const [basemapMenuOpen, setBasemapMenuOpen] = useState(false)
  const menuWrapRef = useRef<HTMLDivElement>(null)

  const effectiveBasemap: AtlasBasemapMode =
    localBasemapOnly && basemap !== 'tactical-dark' ? 'reference' : basemap

  useEffect(() => {
    if (!visible) setBasemapMenuOpen(false)
  }, [visible])

  useEffect(() => {
    if (!basemapMenuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(event.target as Node)) {
        setBasemapMenuOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setBasemapMenuOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [basemapMenuOpen])

  if (!visible) return null

  const activeBasemapMeta =
    BASEMAP_OPTIONS.find((item) => item.id === effectiveBasemap) ?? BASEMAP_OPTIONS[0]

  return (
    <div
      className="map-lens-dock"
      role="toolbar"
      aria-label="Map analytical lenses"
      data-peek-open={compactOffsetForPeek ? 'true' : undefined}
    >
      <div className="relative" ref={menuWrapRef}>
        <button
          type="button"
          className="map-lens-dock-btn"
          aria-haspopup="menu"
          aria-expanded={basemapMenuOpen}
          aria-label="Switch map basemap style"
          title={`Basemap: ${activeBasemapMeta.label}`}
          onClick={() => setBasemapMenuOpen((v) => !v)}
        >
          <MapIcon className="size-3.5" />
          <span>{activeBasemapMeta.shortLabel}</span>
        </button>

        {basemapMenuOpen && (
          <div className="map-lens-basemap-menu" role="menu" aria-label="Basemap style">
            {BASEMAP_OPTIONS.map((opt) => {
              const disabled = Boolean(opt.requiresOnline && localBasemapOnly)
              const active = effectiveBasemap === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  disabled={disabled}
                  title={disabled ? 'Online vector basemap unavailable in offline mode' : opt.label}
                  onClick={() => {
                    onBasemapChange(opt.id)
                    setBasemapMenuOpen(false)
                  }}
                >
                  <span>{opt.label}</span>
                  {active && <span aria-hidden="true">●</span>}
                </button>
              )
            })}
          </div>
        )}
      </div>

      <span className="map-lens-dock-sep" aria-hidden="true" />

      <button
        type="button"
        className="map-lens-dock-btn"
        aria-pressed={isoExposureActive}
        title="Iso-Exposure Probe (E)"
        onClick={onToggleIsoExposure}
      >
        <TargetIcon className="size-3.5" />
        <span>{isoExposureActive && probePinned ? 'Exposure · Pinned' : 'Exposure'}</span>
      </button>

      <button
        type="button"
        className="map-lens-dock-btn"
        aria-pressed={outageGraphActive}
        title="Outage Rerouting & C2 (O)"
        onClick={onToggleOutageGraph}
      >
        <ActivityIcon className="size-3.5" />
        <span>{severedCount > 0 ? `Outage · ${severedCount}` : 'Outage'}</span>
      </button>

      <button
        type="button"
        className="map-lens-dock-btn"
        title="Lift current study area into an interactive 3D terrain cutout"
        onClick={onOpenAoiCutout}
      >
        <BoxIcon className="size-3.5" />
        <span>3D Cutout</span>
      </button>

      <button
        type="button"
        className="map-lens-dock-btn"
        disabled={deconstructBusy}
        title="Explode active map layers into stacked 3D elevation strata"
        onClick={onOpenDeconstruct}
      >
        <LayersIcon className="size-3.5" />
        <span>Deconstruct</span>
      </button>
    </div>
  )
}
