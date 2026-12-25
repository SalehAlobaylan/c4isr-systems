import type { Feature, Geometry } from 'geojson'
import { CheckIcon, PlusIcon, XIcon } from '@/components/icons'
import type { ScopeSnapshot } from '@/lib/api'
import { layerInfo, type AtlasLayer, type ReferenceDrawing } from '../AtlasCanvas'
import { ReadRecords } from '../ReadRecords'
import { citationKey, type CaseCitationKind } from './caseCitationBridge'

interface SelectionPeekCardProps {
  selected: Feature[]
  pinnedPlace?: Feature
  referenceDrawing?: ReferenceDrawing
  canReadGeography: boolean
  canAttachToCase: boolean
  attachedKeys: string[]
  timeLabel: string
  readId?: string
  readScope?: ScopeSnapshot
  onClearSelection: () => void
  onSelectOverlapping: (id: string) => void
  onLocate: (feature: Feature) => void
  onInspect: () => void
  onShowPixels: (recordId: string) => void
  onAttachToCase: (citation: { kind: CaseCitationKind; id: string; label?: string }) => void
  onChooseAggregateRecord: (record: Record<string, unknown>) => void
  onClearPinnedPlace: () => void
  onClearReferenceDrawing: () => void
  onProbeHere?: (lng: number, lat: number) => void
  onOpenAoiCutout?: () => void
  onOpenPlaceIntel?: (feature: Feature) => void
  onRemoveAnnotation?: (id: string) => void
}

function geometryCenter(geometry?: Geometry | null): [number, number] | null {
  if (!geometry) return null
  if (geometry.type === 'Point') {
    const [lng, lat] = geometry.coordinates
    return Number.isFinite(lng) && Number.isFinite(lat) ? [lng, lat] : null
  }
  const ring =
    geometry.type === 'Polygon'
      ? geometry.coordinates[0]
      : geometry.type === 'MultiPolygon'
        ? geometry.coordinates[0]?.[0]
        : geometry.type === 'LineString'
          ? geometry.coordinates
          : undefined
  if (!ring?.length) return null
  let sumLng = 0
  let sumLat = 0
  let count = 0
  for (const pt of ring) {
    if (Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
      sumLng += pt[0]
      sumLat += pt[1]
      count++
    }
  }
  return count > 0 ? [sumLng / count, sumLat / count] : null
}

function citationForFeature(feature: Feature): { kind: CaseCitationKind; id: string; label?: string } | null {
  const p = feature.properties ?? {}
  if (p.aggregate) return null
  const label = String(p.title || p.name || p.recordId || '')
  if (p.kind === 'imagery' && p.recordId) return { kind: 'capture', id: String(p.recordId), label }
  if (p.kind === 'findings' && p.jobId) return { kind: 'analysis', id: String(p.jobId), label }
  if (p.dataset_id) return { kind: 'reference', id: String(p.dataset_id), label }
  if (p.evidenceId) return { kind: 'observation', id: String(p.evidenceId), label }
  if (p.recordId && ['earthquakes', 'thermal', 'weather', 'bulletins'].includes(String(p.kind))) {
    return { kind: 'observation', id: String(p.recordId), label }
  }
  return null
}

export function SelectionPeekCard({
  selected,
  pinnedPlace,
  referenceDrawing,
  canReadGeography,
  canAttachToCase,
  attachedKeys,
  timeLabel,
  readId,
  readScope,
  onClearSelection,
  onSelectOverlapping,
  onLocate,
  onInspect,
  onShowPixels,
  onAttachToCase,
  onChooseAggregateRecord,
  onClearPinnedPlace,
  onClearReferenceDrawing,
  onProbeHere,
  onOpenAoiCutout,
  onOpenPlaceIntel,
  onRemoveAnnotation,
}: SelectionPeekCardProps) {
  const record = selected[0]

  // 1. Primary selected map feature (evidence, imagery, track, reference)
  if (record) {
    const props = record.properties ?? {}
    const kindKey = String(props.kind ?? '') as AtlasLayer
    const info = kindKey in layerInfo ? layerInfo[kindKey] : undefined
    const citation = citationForFeature(record)
    const alreadyAttached = citation ? attachedKeys.includes(citationKey(citation.kind, citation.id)) : false
    const center = geometryCenter(record.geometry)
    const isPolygonal = record.geometry?.type === 'Polygon' || record.geometry?.type === 'MultiPolygon'

    return (
      <section className="map-peek-card atlas-peek" aria-label="Selected map object">
        <header className="map-peek-head">
          <span className="map-peek-kind">
            {info && (
              <span style={{ color: `var(${info.token})` }} aria-hidden="true">
                {info.glyph}
              </span>
            )}
            <span>{info?.name ?? props.kind ?? 'Reference feature'}</span>
          </span>
          <button
            type="button"
            className="map-drawer-iconbtn"
            aria-label="Clear selected map object"
            onClick={onClearSelection}
          >
            <XIcon className="size-4" />
          </button>
        </header>

        <div className="map-peek-body">
          {selected.length > 1 && (
            <label className="block">
              <span className="ux-muted">Overlapping objects ({selected.length})</span>
              <select
                className="atlas-field mt-1"
                value={String(record.id ?? props.recordId ?? 0)}
                onChange={(e) => onSelectOverlapping(e.target.value)}
              >
                {selected.map((f, i) => (
                  <option key={i} value={String(f.id ?? f.properties?.recordId ?? 0)}>
                    {f.properties?.title ?? f.properties?.name ?? f.properties?.kind ?? 'Reference'}
                  </option>
                ))}
              </select>
            </label>
          )}

          <h2>
            <bdi dir="auto">{props.title || props.name || 'Retained reference feature'}</bdi>
          </h2>

          {props.temperature != null && (
            <p className="atlas-weather-value font-mono">
              {Number(props.temperature).toFixed(1)} °C{' '}
              <span className="ux-muted">
                Wind {props.wind == null ? 'unknown' : `${Number(props.wind).toFixed(1)} m/s`}
              </span>
            </p>
          )}

          {(kindKey === 'aircraft' || kindKey === 'vessels') && !props.aggregate && (
            <p className="atlas-weather-value font-mono">
              {props.onGround === true
                ? 'On ground'
                : props.altitude != null
                  ? `${Math.round(Number(props.altitude)).toLocaleString()} m`
                  : 'Alt unknown'}
              {' · '}
              {props.speedMps != null
                ? `${Math.round(Number(props.speedMps) * 1.94384)} kt`
                : 'Speed unknown'}
              {' · '}
              {props.course != null ? `${Math.round(Number(props.course))}°` : 'Hdg unknown'}
              {props.originCountry ? (
                <span className="ux-muted"> · {String(props.originCountry)}</span>
              ) : null}
            </p>
          )}

          {props.kind === 'operational' && (
            <div className="space-y-1.5 rounded border border-[var(--emad-border-subtle)] bg-[var(--emad-surface-inset)] p-2 text-[11px]">
              <div className="flex flex-wrap gap-1.5 font-mono">
                {props.solution && <span className="ux-status">{String(props.solution).replaceAll('_', ' ')}</span>}
                {props.classification && <span className="ux-status">{String(props.classification).replaceAll('_', ' ')}</span>}
                {props.verdict && <span className="ux-status">{String(props.verdict).replaceAll('_', ' ')}</span>}
                {props['emad:provenance'] && (
                  <span className="ux-status">{String(props['emad:provenance']).replaceAll('_', ' ')}</span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-[var(--emad-text-secondary)]">
                {props.voiScore != null && <span>VoI Score: <strong>{String(props.voiScore)}</strong></span>}
                {props.worldPopIsolated != null && <span>Pop Isolated: <strong>{Number(props.worldPopIsolated).toLocaleString()}</strong></span>}
                {props.detourMinutes != null && <span>Detour: <strong>+{String(props.detourMinutes)} min</strong></span>}
                {props.residualDistanceM != null && <span>SAR Residual: <strong>{String(props.residualDistanceM)} m</strong></span>}
                {props.lengthM != null && <span>Length: <strong>{String(props.lengthM)} m</strong></span>}
                {props.timeToImpactHours != null && <span>Intake TTI: <strong>{String(props.timeToImpactHours)} h</strong></span>}
                {props.hazardScore != null && <span>Hazard: <strong>{String(props.hazardScore)}</strong></span>}
                {props.mndwi != null && <span>MNDWI: <strong>{String(props.mndwi)}</strong></span>}
                {props.rbr != null && <span>RBR: <strong>{String(props.rbr)}</strong></span>}
              </div>
              {props.fieldInspectorVerdict && (
                <div className="text-[10px] text-[var(--emad-text-primary)]">
                  Field Inspector Verdict: <strong className="font-mono">{String(props.fieldInspectorVerdict).replaceAll('_', ' ')}</strong>
                </div>
              )}
            </div>
          )}

          {props.kind === 'annotation' && (
            <div className="space-y-1 rounded border border-[var(--emad-border-subtle)] bg-[var(--emad-surface-inset)] p-2 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <span className="ux-status font-mono">{String(props['emad:provenance'] ?? 'human_annotation')}</span>
                {center && (
                  <span className="font-mono text-[10px] text-[var(--emad-text-secondary)]">
                    {center[1].toFixed(4)}°, {center[0].toFixed(4)}°
                  </span>
                )}
              </div>
              {props.notes && <p className="text-[var(--emad-text-secondary)]">{String(props.notes)}</p>}
            </div>
          )}

          <p className="map-peek-meta">
            {props.date
              ? new Date(props.date).toLocaleString()
              : props.meaning ?? 'Source version retained; observation time not supplied.'}
          </p>

          <p className="map-peek-meta">
            {props.source ||
              props.sourceId ||
              (props.aggregate ? 'Multiple retained records; inspect individual sources' : 'Reference geography')}
            {props.uncertainty ? ` · ${props.uncertainty}` : ''}
          </p>

          <p className="ux-muted">{timeLabel}</p>

          {props.validityStatus && (
            <p role="status" className="ux-notice">
              Current retained provider status: {String(props.validityStatus).replaceAll('_', ' ')}. This is
              separate from the selected historical interpretation and is not independent verification.
            </p>
          )}
          {props.outsideQuery && (
            <p className="ux-notice">
              Pinned record outside the selected query. Its own date and location are preserved.
            </p>
          )}
          {props.reviewStatus && (
            <p className="ux-notice">Workflow: {props.reviewStatus} · algorithmic geometry; inspect human review</p>
          )}
          {props.synthetic === true && <p className="ux-notice">Synthetic development inputs</p>}
          {props.status && (
            <p className="ux-status w-fit">
              {props.status} · {Math.round(Number(props.ageSeconds ?? 0) / 60)} minutes since reported validity
            </p>
          )}
          {props.aggregate && <p className="ux-muted">Display aggregate · {props.count} records. Zoom for reported positions.</p>}
          {props.aggregate &&
            readId &&
            readScope &&
            ['earthquakes', 'thermal', 'events'].includes(String(props.kind)) && (
              <ReadRecords
                scope={readScope}
                readId={readId}
                family={String(props.kind)}
                aggregate={String(props.aggregateId ?? '')}
                onChoose={(v) => onChooseAggregateRecord(v)}
              />
            )}
        </div>

        <div className="map-peek-actions">
          <button type="button" className="ux-button" onClick={() => onLocate(record)}>
            Locate
          </button>
          {canAttachToCase && citation && (
            <button
              type="button"
              className="ux-button"
              disabled={alreadyAttached}
              onClick={() => onAttachToCase(citation)}
            >
              {alreadyAttached ? (
                <>
                  <CheckIcon className="size-3.5" /> In case
                </>
              ) : (
                <>
                  <PlusIcon className="size-3.5" /> Attach to case
                </>
              )}
            </button>
          )}
          {props.kind === 'imagery' && props.recordId && (
            <button
              type="button"
              className="ux-button"
              data-primary="true"
              onClick={() => onShowPixels(String(props.recordId))}
            >
              Show pixels
            </button>
          )}
          {onProbeHere && center && (
            <button
              type="button"
              className="ux-button"
              onClick={() => onProbeHere(center[0], center[1])}
            >
              Probe here
            </button>
          )}
          {onOpenAoiCutout && isPolygonal && (
            <button type="button" className="ux-button" onClick={onOpenAoiCutout}>
              3D Cutout
            </button>
          )}
          {onOpenPlaceIntel && (
            <button type="button" className="ux-button" onClick={() => onOpenPlaceIntel(record)}>
              Place Intel
            </button>
          )}
          {props.kind === 'annotation' && onRemoveAnnotation && (
            <button
              type="button"
              className="ux-button"
              onClick={() => {
                onRemoveAnnotation(String(record.id ?? props.id ?? ''))
                onClearSelection()
              }}
            >
              Remove annotation
            </button>
          )}
          <button
            type="button"
            className="ux-button ml-auto"
            onClick={onInspect}
            disabled={Boolean(props.aggregate) || props.kind === 'operational' || props.kind === 'annotation'}
          >
            Inspect
          </button>
        </div>
      </section>
    )
  }

  // 2. Pinned Arabic / geographic place point (previously an unstyled top banner)
  if (canReadGeography && pinnedPlace) {
    const placeCenter = geometryCenter(pinnedPlace.geometry)
    return (
      <section className="map-peek-card" aria-label="Selected place reference">
        <header className="map-peek-head">
          <span className="map-peek-kind">Place point</span>
        </header>
        <div className="map-peek-body">
          <h2>
            <bdi dir="auto">{pinnedPlace.properties?.name}</bdi>
          </h2>
          <p className="map-peek-meta">
            <bdi dir="auto">{pinnedPlace.properties?.publisherRegion}</bdi>
          </p>
          {pinnedPlace.properties?.allowTerrainDisplay === true && (
            <p className="ux-muted">
              3D place reference <code>{String(pinnedPlace.id)}</code>
            </p>
          )}
        </div>
        <div className="map-peek-actions">
          <button type="button" className="ux-button" onClick={() => onLocate(pinnedPlace)}>
            Locate
          </button>
          {onProbeHere && placeCenter && (
            <button
              type="button"
              className="ux-button"
              onClick={() => onProbeHere(placeCenter[0], placeCenter[1])}
            >
              Probe here
            </button>
          )}
          {onOpenAoiCutout && (
            <button type="button" className="ux-button" onClick={onOpenAoiCutout}>
              3D Cutout
            </button>
          )}
          <button type="button" className="ux-button ml-auto" onClick={onClearPinnedPlace}>
            Clear place selection
          </button>
        </div>
      </section>
    )
  }

  // 3. Selected vector reference drawing (previously an unstyled top banner)
  if (canReadGeography && referenceDrawing) {
    return (
      <section className="map-peek-card" aria-label="Selected reference drawing">
        <header className="map-peek-head">
          <span className="map-peek-kind">{referenceDrawing.family.replaceAll('-', ' ')}</span>
        </header>
        <div className="map-peek-body">
          <h2>
            <bdi dir="auto">{referenceDrawing.name || 'Unnamed drawing'}</bdi>
          </h2>
          <p className="map-peek-meta">
            <bdi dir="auto">{referenceDrawing.attribution}</bdi>
          </p>
          <p className="ux-muted">
            <code>{referenceDrawing.id}</code>
          </p>
        </div>
        <div className="map-peek-actions">
          <button type="button" className="ux-button ml-auto" onClick={onClearReferenceDrawing}>
            Clear drawing selection
          </button>
        </div>
      </section>
    )
  }

  return null
}

export type { Geometry }
