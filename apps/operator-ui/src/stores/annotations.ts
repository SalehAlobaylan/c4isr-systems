import { useSyncExternalStore } from 'react'
import type { Feature, FeatureCollection, Geometry } from 'geojson'

export type AnnotationKind = 'note' | 'line' | 'arrow' | 'outline' | 'ruler' | 'milsymbol'

export interface TacticalAnnotation {
  id: string
  kind: AnnotationKind
  label: string
  sidc?: string
  colorToken: 'accent' | 'caution' | 'critical' | 'positive' | 'ink'
  geometry: Geometry
  measurement?: string
  createdAt: string
  provenance: 'human_annotation'
}

const STORAGE_KEY = 'emad.tactical-annotations.v1'

function loadInitial(): TacticalAnnotation[] {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (x): x is TacticalAnnotation =>
        Boolean(x && typeof x.id === 'string' && typeof x.label === 'string' && x.geometry && typeof x.geometry.type === 'string'),
    )
  } catch {
    return []
  }
}

let annotations: TacticalAnnotation[] = loadInitial()
const listeners = new Set<() => void>()

function persistAndEmit() {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(annotations))
  } catch {
    // Ignore storage quota errors in restricted browsing modes.
  }
  for (const listener of listeners) listener()
}

export function haversineDistanceKm(coords: number[][]): number {
  const toRad = (d: number) => (d * Math.PI) / 180
  let total = 0
  for (let i = 1; i < coords.length; i++) {
    const [lon1, lat1] = coords[i - 1]
    const [lon2, lat2] = coords[i]
    const dLat = toRad(lat2 - lat1)
    const dLon = toRad(lon2 - lon1)
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2
    total += 6371.0088 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
  }
  return total
}

export function exportAnnotationsGeoJSON(items: TacticalAnnotation[] = annotations): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: items.map((item): Feature => ({
      type: 'Feature',
      id: item.id,
      geometry: item.geometry,
      properties: {
        label: item.label,
        annotationKind: item.kind,
        colorToken: item.colorToken,
        sidc: item.sidc ?? null,
        measurement: item.measurement ?? null,
        createdAt: item.createdAt,
        'emad:provenance': 'human_annotation',
        'prov:wasAttributedTo': 'operator_markup',
        'emad:limitation': 'Human-authored tactical annotation; never sensor evidence or administrative claim.',
      },
    })),
  }
}

export function parseAnnotationsGeoJSON(rawText: string): TacticalAnnotation[] {
  const parsed = JSON.parse(rawText) as Partial<FeatureCollection>
  if (parsed?.type !== 'FeatureCollection' || !Array.isArray(parsed.features)) {
    throw new Error('GeoJSON import requires a FeatureCollection.')
  }
  const imported: TacticalAnnotation[] = []
  for (const f of parsed.features.slice(0, 500)) {
    if (!f || f.type !== 'Feature' || !f.geometry) continue
    const props = (f.properties ?? {}) as Record<string, unknown>
    const rawKind = props.annotationKind
    const kind: AnnotationKind =
      rawKind === 'note' || rawKind === 'line' || rawKind === 'arrow' || rawKind === 'outline' || rawKind === 'ruler' || rawKind === 'milsymbol'
        ? rawKind
        : f.geometry.type === 'Point'
          ? 'note'
          : f.geometry.type === 'LineString'
            ? 'line'
            : 'outline'
    const rawColor = props.colorToken
    const colorToken: TacticalAnnotation['colorToken'] =
      rawColor === 'accent' || rawColor === 'caution' || rawColor === 'critical' || rawColor === 'positive' || rawColor === 'ink'
        ? rawColor
        : 'accent'
    let measurement = typeof props.measurement === 'string' ? props.measurement : undefined
    if (!measurement && f.geometry.type === 'LineString' && f.geometry.coordinates.length >= 2) {
      measurement = `${haversineDistanceKm(f.geometry.coordinates as number[][]).toFixed(2)} km`
    }
    imported.push({
      id: typeof f.id === 'string' && f.id.trim() ? f.id : `ann_${crypto.randomUUID().slice(0, 12)}`,
      kind,
      label: typeof props.label === 'string' && props.label.trim() ? props.label.slice(0, 120) : `${kind.toUpperCase()} annotation`,
      sidc: typeof props.sidc === 'string' && props.sidc.trim() ? props.sidc.slice(0, 30) : undefined,
      colorToken,
      geometry: f.geometry,
      measurement,
      createdAt: typeof props.createdAt === 'string' ? props.createdAt : new Date().toISOString(),
      provenance: 'human_annotation',
    })
  }
  return imported
}

export const annotationStore = {
  getSnapshot(): TacticalAnnotation[] {
    return annotations
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  add(input: Omit<TacticalAnnotation, 'id' | 'createdAt' | 'provenance'>) {
    const next: TacticalAnnotation = {
      ...input,
      id: `ann_${crypto.randomUUID().slice(0, 12)}`,
      createdAt: new Date().toISOString(),
      provenance: 'human_annotation',
    }
    annotations = [next, ...annotations].slice(0, 500)
    persistAndEmit()
    return next
  },
  importGeoJSON(rawText: string): number {
    const incoming = parseAnnotationsGeoJSON(rawText)
    const existing = new Set(annotations.map((a) => a.id))
    const merged = [...incoming.filter((a) => !existing.has(a.id)), ...annotations].slice(0, 500)
    annotations = merged
    persistAndEmit()
    return incoming.length
  },
  remove(id: string) {
    annotations = annotations.filter((a) => a.id !== id)
    persistAndEmit()
  },
  clearAll() {
    annotations = []
    persistAndEmit()
  },
}

export function useTacticalAnnotations(): TacticalAnnotation[] {
  return useSyncExternalStore(annotationStore.subscribe, annotationStore.getSnapshot, annotationStore.getSnapshot)
}
