import { useState } from 'react'
import type { Feature, FeatureCollection, Geometry } from 'geojson'
import {
  annotationStore,
  exportAnnotationsGeoJSON,
  useTacticalAnnotations,
  type AnnotationKind,
} from '@/stores/annotations'

function annotationCenter(geom: Geometry): [number, number] | null {
  if (geom.type === 'Point') return [geom.coordinates[0], geom.coordinates[1]]
  if (geom.type === 'LineString' && geom.coordinates.length > 0) return [geom.coordinates[0][0], geom.coordinates[0][1]]
  if (geom.type === 'Polygon' && geom.coordinates[0]?.length > 0) return [geom.coordinates[0][0][0], geom.coordinates[0][0][1]]
  return null
}

interface SpatialToolsPanelProps {
  mode: 'inspect' | 'measure' | 'area'
  drawCount: number
  measurement: string
  hasSketchArea: boolean
  sketch?: FeatureCollection
  coordinates: string
  radius: string
  subdivisions: Feature[]
  onSetMode: (mode: 'inspect' | 'measure' | 'area') => void
  onCoordinatesChange: (value: string) => void
  onRadiusChange: (value: string) => void
  onKeyboardCoordinates: () => void
  onFinishSketch: () => void
  onReturnNamedArea: () => void
  onCreateBuffer: () => void
  onUseViewportArea: () => void
  onChooseSubdivision: (feature: Feature) => void
  onFocusPoint?: (lng: number, lat: number) => void
  onOpenDeconstruct?: () => void
  onOpenAoiCutout?: () => void
  windActive?: boolean
  onClearWind?: () => void
  isoExposureActive?: boolean
  onToggleIsoExposure?: () => void
  outageGraphActive?: boolean
  onToggleOutageGraph?: () => void
}

export function SpatialToolsPanel({
  mode,
  drawCount,
  measurement,
  hasSketchArea,
  sketch,
  coordinates,
  radius,
  subdivisions,
  onSetMode,
  onCoordinatesChange,
  onRadiusChange,
  onKeyboardCoordinates,
  onFinishSketch,
  onReturnNamedArea,
  onCreateBuffer,
  onUseViewportArea,
  onChooseSubdivision,
  onFocusPoint,
  onOpenDeconstruct,
  onOpenAoiCutout,
  windActive,
  onClearWind,
  isoExposureActive,
  onToggleIsoExposure,
  outageGraphActive,
  onToggleOutageGraph,
}: SpatialToolsPanelProps) {
  const annotations = useTacticalAnnotations()
  const [noteLabel, setNoteLabel] = useState('')
  const [noteKind, setNoteKind] = useState<AnnotationKind>('note')
  const [noteSidc, setNoteSidc] = useState('')
  const [annStatus, setAnnStatus] = useState('')

  const handlePinAnnotation = () => {
    const parts = coordinates.split(',').map((s) => Number(s.trim()))
    if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
      setAnnStatus('Enter valid longitude, latitude above before pinning a tactical annotation.')
      return
    }
    const [lng, lat] = parts
    const label = noteLabel.trim() || `${noteKind.toUpperCase()} @ ${lat.toFixed(4)}, ${lng.toFixed(4)}`
    annotationStore.add({
      kind: noteKind,
      label,
      sidc: noteKind === 'milsymbol' && noteSidc.trim() ? noteSidc.trim() : undefined,
      colorToken: noteKind === 'milsymbol' ? 'critical' : 'accent',
      geometry: { type: 'Point', coordinates: [lng, lat] },
      measurement: measurement || undefined,
    })
    setNoteLabel('')
    setAnnStatus(`Pinned ${noteKind} annotation (human_annotation provenance).`)
  }

  const handleSaveSketchAsAnnotation = () => {
    const feat = sketch?.features?.find((f) => f.geometry.type === 'LineString' || f.geometry.type === 'Polygon')
    if (!feat) {
      setAnnStatus('Draw a measurement line or study polygon on the map first.')
      return
    }
    const kind: AnnotationKind = feat.geometry.type === 'Polygon' ? 'outline' : 'ruler'
    annotationStore.add({
      kind,
      label: noteLabel.trim() || (measurement ? `Sketch (${measurement})` : `Drawn ${kind}`),
      colorToken: 'accent',
      geometry: feat.geometry,
      measurement: measurement || undefined,
    })
    setNoteLabel('')
    setAnnStatus(`Saved drawn ${kind} as tactical annotation (human_annotation provenance).`)
  }

  const handleExportGeoJSON = () => {
    const fc = exportAnnotationsGeoJSON(annotations)
    const blob = new Blob([JSON.stringify(fc, null, 2)], { type: 'application/geo+json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `emad-annotations-${new Date().toISOString().slice(0, 10)}.geojson`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const handleImportGeoJSON = async (file: File | undefined) => {
    if (!file) return
    try {
      const count = annotationStore.importGeoJSON(await file.text())
      setAnnStatus(`Imported ${count} tactical annotation${count === 1 ? '' : 's'} as human_annotation.`)
    } catch (e) {
      setAnnStatus(e instanceof Error ? e.message : 'GeoJSON import failed.')
    }
  }

  return (
    <div className="map-drawer-pane">
      {(onOpenDeconstruct || onOpenAoiCutout || onToggleIsoExposure || onToggleOutageGraph) && (
        <div className="map-card">
          <div className="map-panel-section-head">
            <h3>Analytical 3D &amp; strata views</h3>
          </div>
          <div className="flex flex-wrap gap-2">
            {onToggleIsoExposure && (
              <button
                type="button"
                className="ux-button"
                aria-pressed={isoExposureActive}
                onClick={onToggleIsoExposure}
              >
                {isoExposureActive ? 'Hide Iso-Exposure Probe' : 'Iso-Exposure Probe'}
              </button>
            )}
            {onToggleOutageGraph && (
              <button
                type="button"
                className="ux-button"
                aria-pressed={outageGraphActive}
                onClick={onToggleOutageGraph}
              >
                {outageGraphActive ? 'Hide Outage Rerouting' : 'Outage Rerouting & C2'}
              </button>
            )}
            {onOpenAoiCutout && (
              <button type="button" className="ux-button" onClick={onOpenAoiCutout}>
                Lift AOI to 3D cutout
              </button>
            )}
            {onOpenDeconstruct && (
              <button type="button" className="ux-button" onClick={onOpenDeconstruct}>
                Deconstruct view (CSS-3D)
              </button>
            )}
            {windActive && onClearWind && (
              <button type="button" className="ux-button" onClick={onClearWind}>
                Clear wind streamlines
              </button>
            )}
          </div>
          <p className="ux-muted">
            Also pinned to the bottom-center canvas lens dock and right-click menu.
          </p>
        </div>
      )}

      {/* Draw & Measure */}
      <div className="map-card">
        <div className="map-panel-section-head">
          <h3>Draw &amp; measure</h3>
        </div>
        <div className="map-subtabs" role="group" aria-label="Map interaction mode">
          <button
            type="button"
            aria-pressed={mode === 'inspect'}
            onClick={() => onSetMode('inspect')}
          >
            Inspect
          </button>
          <button
            type="button"
            aria-pressed={mode === 'measure'}
            onClick={() => onSetMode('measure')}
          >
            Measure
          </button>
          <button
            type="button"
            aria-pressed={mode === 'area'}
            onClick={() => onSetMode('area')}
          >
            Study area
          </button>
        </div>
        <p className="ux-muted">
          PostGIS WGS84 geodesic measurements. Study polygons are analyst boundaries, never administrative or
          maritime claims.
        </p>
        {measurement && (
          <p role="status" className="ux-notice font-mono">
            {measurement}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="ux-button"
            disabled={drawCount < 2}
            onClick={onFinishSketch}
          >
            Finish drawing
          </button>
          {drawCount >= 2 && (
            <button type="button" className="ux-button" onClick={handleSaveSketchAsAnnotation}>
              Save sketch as annotation
            </button>
          )}
          {hasSketchArea && (
            <button type="button" className="ux-button" onClick={onReturnNamedArea}>
              Return to named area
            </button>
          )}
        </div>
      </div>

      {/* Viewport as Analytical Scope (consolidated here from Filters!) */}
      <div className="map-inset-card">
        <div className="map-panel-section-head">
          <h3>Viewport as analytical area</h3>
        </div>
        <p className="ux-muted">
          Panning changes the camera only. Use this view deliberately to commit the current frame as the bounded
          analytical scope.
        </p>
        <div>
          <button type="button" className="ux-button" onClick={onUseViewportArea}>
            Use this view
          </button>
        </div>
      </div>

      {/* Coordinates & Context Buffer */}
      <div className="map-card">
        <div className="map-panel-section-head">
          <h3>Coordinates &amp; nearby buffer</h3>
        </div>
        <label className="block">
          <span>Longitude, latitude</span>
          <input
            className="atlas-field font-mono"
            value={coordinates}
            placeholder="39.18,21.5"
            onChange={(e) => onCoordinatesChange(e.target.value)}
          />
        </label>
        <div>
          <button type="button" className="ux-button" onClick={onKeyboardCoordinates}>
            {mode === 'inspect' ? 'Locate coordinates' : 'Add point'}
          </button>
        </div>
        <label className="block pt-2 border-t border-edge">
          <span>Surrounding context radius (metres)</span>
          <input
            className="atlas-field font-mono"
            type="number"
            min="100"
            max="50000"
            value={radius}
            onChange={(e) => onRadiusChange(e.target.value)}
          />
        </label>
        <div>
          <button type="button" className="ux-button" onClick={onCreateBuffer}>
            Create nearby context area
          </button>
        </div>
        <p className="ux-muted">
          Uses the coordinates above, or the camera centre. This context buffer does not define maritime
          jurisdiction.
        </p>
      </div>

      {/* Tactical Annotations & PROV-O GeoJSON Export / Import */}
      <div className="map-card">
        <div className="map-panel-section-head">
          <h3>Tactical annotations ({annotations.length})</h3>
        </div>
        <p className="ux-muted">
          Pinned notes, arrows, outlines, rulers and optional MIL-STD-2525D SIDC tags carry explicit{' '}
          <code>human_annotation</code> provenance and remain separate from sensor evidence.
        </p>
        <div className="space-y-2">
          <label className="block">
            <span>Kind</span>
            <select
              className="atlas-field"
              value={noteKind}
              onChange={(e) => setNoteKind(e.target.value as AnnotationKind)}
            >
              <option value="note">Note</option>
              <option value="arrow">Arrow</option>
              <option value="line">Line</option>
              <option value="outline">Outline</option>
              <option value="ruler">Ruler</option>
              <option value="milsymbol">MIL-STD-2525D</option>
            </select>
          </label>
          <label className="block">
            <span>Label</span>
            <input
              className="atlas-field"
              value={noteLabel}
              maxLength={120}
              placeholder="e.g. Anchorage: 60+ ships"
              onChange={(e) => setNoteLabel(e.target.value)}
            />
          </label>
        </div>
        {noteKind === 'milsymbol' && (
          <label className="block">
            <span>SIDC code (MIL-STD-2525D/E)</span>
            <input
              className="atlas-field font-mono"
              value={noteSidc}
              maxLength={30}
              placeholder="e.g. 10033000001202000000"
              onChange={(e) => setNoteSidc(e.target.value)}
            />
          </label>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" className="ux-button" onClick={handlePinAnnotation}>
            Pin at coordinates
          </button>
          <button
            type="button"
            className="ux-button"
            disabled={annotations.length === 0}
            onClick={handleExportGeoJSON}
          >
            Export GeoJSON
          </button>
          <label className="ux-button cursor-pointer">
            Import GeoJSON
            <input
              type="file"
              className="sr-only"
              accept=".geojson,.json,application/geo+json,application/json"
              onChange={(e) => void handleImportGeoJSON(e.target.files?.[0])}
            />
          </label>
          {annotations.length > 0 && (
            <button type="button" className="ux-button" onClick={() => annotationStore.clearAll()}>
              Clear all
            </button>
          )}
        </div>
        {annStatus && (
          <p role="status" className="ux-muted text-xs">
            {annStatus}
          </p>
        )}
        {annotations.length > 0 && (
          <ul className="space-y-1.5 border-t border-edge pt-2 text-xs">
            {annotations.map((ann) => {
              const pt = annotationCenter(ann.geometry)
              return (
                <li key={ann.id} className="rounded border border-edge bg-canvas p-1.5 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium text-ink truncate">{ann.label}</div>
                    <div className="ux-muted font-mono text-[10px]">
                      {ann.kind} · {ann.provenance}
                      {ann.measurement ? ` · ${ann.measurement}` : ''}
                    </div>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    {pt && onFocusPoint && (
                      <button
                        type="button"
                        className="ux-button text-xs"
                        onClick={() => onFocusPoint(pt[0], pt[1])}
                      >
                        Focus
                      </button>
                    )}
                    <button
                      type="button"
                      className="ux-button text-xs"
                      onClick={() => annotationStore.remove(ann.id)}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {/* Admitted Subdivisions */}
      <div className="map-card">
        <div className="map-panel-section-head">
          <h3>Admitted subdivisions</h3>
        </div>
        <label className="block">
          <span className="sr-only">Admitted subdivisions</span>
          <select
            aria-label="Admitted subdivisions"
            className="atlas-field mt-0"
            value=""
            onChange={(e) => {
              const found = subdivisions.find((v) => String(v.id) === e.target.value)
              if (found) onChooseSubdivision(found)
            }}
          >
            <option value="">Choose region / study area</option>
            {subdivisions.map((f) => (
              <option key={String(f.id)} value={String(f.id)}>
                {f.properties?.name} · {f.properties?.kind}
              </option>
            ))}
          </select>
        </label>
        <p className="ux-muted">Only admitted subdivisions appear. Place points do not invent city limits.</p>
      </div>
    </div>
  )
}
