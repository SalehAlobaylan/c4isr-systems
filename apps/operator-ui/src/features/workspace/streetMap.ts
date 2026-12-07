import maplibregl, {type Map as LibreMap} from 'maplibre-gl'
import {EtagMismatch, FileSource, PMTiles, TileType, type RangeResponse, type Source} from 'pmtiles'
import {registerTimeoutProtocol} from '@/components/map/resilientProtocol'
import {createTerrainTileCache} from '@/components/map/terrainController'

export const streetAttribution = '© OpenStreetMap contributors · ODbL 1.0'

export interface StreamingPMTilesDescriptor {
  kind: 'range'
  displayId: string
  etag: string
  bytes: number
  recipe: string
  fetchRange: (
    offset: number,
    length: number,
    signal?: AbortSignal,
    etag?: string,
  ) => Promise<{ data: ArrayBuffer; etag?: string }>
}

export type PMTilesInput = ArrayBuffer | StreamingPMTilesDescriptor

class RangePMTilesSource implements Source {
  private readonly desc: StreamingPMTilesDescriptor

  constructor(desc: StreamingPMTilesDescriptor) {
    this.desc = desc
  }

  getKey(): string {
    return `emad-display://${this.desc.displayId}`
  }

  async getBytes(
    offset: number,
    length: number,
    signal?: AbortSignal,
    etag?: string,
  ): Promise<RangeResponse> {
    const clamped = this.desc.bytes > 0
      ? Math.max(0, Math.min(length, this.desc.bytes - offset))
      : Math.max(0, length)
    if (clamped === 0) {
      return { data: new ArrayBuffer(0), etag: this.desc.etag }
    }
    const res = await this.desc.fetchRange(offset, clamped, signal, etag ?? this.desc.etag)
    if (etag && res.etag) {
      const normalize = (v: string) => v.trim().replace(/^"|"$/g, '')
      if (normalize(res.etag) !== normalize(etag)) {
        throw new EtagMismatch(`ETag mismatch on ${this.desc.displayId}`)
      }
    }
    return {
      data: res.data.byteLength > clamped ? res.data.slice(0, clamped) : res.data,
      etag: res.etag ?? this.desc.etag,
    }
  }
}

function openPMTilesArchive(input: PMTilesInput, fallbackFilename: string): PMTiles {
  if (input instanceof ArrayBuffer) {
    return new PMTiles(new FileSource(new File([input], fallbackFilename)))
  }
  return new PMTiles(new RangePMTilesSource(input))
}

export interface StreetArchiveHandle {
  bounds: [number, number, number, number]
  minZoom: number
  maxZoom: number
  setBuildings3D: (enabled: boolean) => void
  close: () => void
}

export async function openStreetArchive(
  map: LibreMap,
  input: PMTilesInput,
  signal: AbortSignal,
  before?: string,
  options?: { buildings3D?: boolean },
): Promise<StreetArchiveHandle> {
  const archive = openPMTilesArchive(input, 'retained-street-map.pmtiles')
  const header = await archive.getHeader()
  signal.throwIfAborted()
  const isV1 = !(input instanceof ArrayBuffer) && input.recipe === 'street-pmtiles-v1'
  const validZoom = isV1
    ? header.minZoom === 12 && header.maxZoom === 16
    : header.minZoom >= 8 && header.minZoom <= 12 && header.maxZoom >= 14 && header.maxZoom <= 16 && header.minZoom <= header.maxZoom
  if (header.specVersion !== 3 || header.tileType !== TileType.Mvt || !validZoom) {
    throw new Error('The retained street archive is unsupported.')
  }
  const bounds: [number, number, number, number] = [header.minLon, header.minLat, header.maxLon, header.maxLat]
  const scheme = `emadstreet${crypto.randomUUID().replaceAll('-', '')}`
  const source = 'retained-streets'
  const layers = ['street-water', 'street-buildings', 'street-buildings-3d', 'street-roads']
  const unregisterProtocol = registerTimeoutProtocol(
    scheme,
    async (url, protoSignal) => {
      const [z, x, y] = url.slice(scheme.length + 3).split('/').map(Number)
      const tileSignal = AbortSignal.any([signal, protoSignal])
      const tile = await archive.getZxy(z, x, y, tileSignal)
      tileSignal.throwIfAborted()
      return {data: tile?.data ?? new ArrayBuffer(0)}
    },
    {timeoutMs: 8000},
  )
  function close() {
    unregisterProtocol()
    if (!map.getStyle()) return
    for (const layer of layers) if (map.getLayer(layer)) map.removeLayer(layer)
    if (map.getSource(source)) map.removeSource(source)
  }
  function setBuildings3D(enabled: boolean) {
    if (!map.getStyle()) return
    if (map.getLayer('street-buildings-3d')) {
      map.setLayoutProperty('street-buildings-3d', 'visibility', enabled ? 'visible' : 'none')
    }
    if (map.getLayer('street-buildings')) {
      map.setPaintProperty('street-buildings', 'fill-opacity', enabled ? 0.16 : 0.38)
    }
  }
  const buildingHeightExpr: maplibregl.ExpressionSpecification = [
    'case',
    ['>', ['to-number', ['get', 'height'], 0], 0],
    ['to-number', ['get', 'height'], 8],
    ['>', ['to-number', ['get', 'building:levels'], 0], 0],
    ['*', ['to-number', ['get', 'building:levels'], 3], 3],
    8,
  ]
  const buildingBaseExpr: maplibregl.ExpressionSpecification = [
    'case',
    ['>', ['to-number', ['get', 'min_height'], 0], 0],
    ['to-number', ['get', 'min_height'], 0],
    0,
  ]
  const buildings3D = Boolean(options?.buildings3D)
  try {
    map.addSource(source, {
      type: 'vector',
      tiles: [`${scheme}://{z}/{x}/{y}`],
      bounds,
      minzoom: header.minZoom,
      maxzoom: header.maxZoom,
      attribution: streetAttribution,
      promoteId: 'source_id',
    })
    map.addLayer({
      id: layers[0],
      type: 'fill',
      source,
      'source-layer': 'water',
      minzoom: header.minZoom,
      maxzoom: 17,
      paint: {'fill-color': '#386b85', 'fill-opacity': .72},
    }, before)
    map.addLayer({
      id: layers[1],
      type: 'fill',
      source,
      'source-layer': 'buildings',
      minzoom: Math.max(13, header.minZoom),
      maxzoom: 17,
      paint: {'fill-color': '#74838b', 'fill-opacity': buildings3D ? .16 : .38},
    }, before)
    const buildingColorExpr: maplibregl.ExpressionSpecification = [
      'case',
      ['>=', buildingHeightExpr, 35], '#6b7f8c',
      ['>=', buildingHeightExpr, 16], '#7b8d98',
      '#8a99a2',
    ]
    map.addLayer({
      id: layers[3],
      type: 'line',
      source,
      'source-layer': 'roads',
      minzoom: header.minZoom,
      maxzoom: 17,
      paint: {
        'line-color': ['match', ['get', 'highway'], ['motorway', 'trunk', 'primary'], '#c1aa80', '#899ca5'],
        'line-width': ['interpolate', ['linear'], ['zoom'], header.minZoom, .6, 16, 2.4],
      },
    }, before)
    map.addLayer({
      id: layers[2],
      type: 'fill-extrusion',
      source,
      'source-layer': 'buildings',
      minzoom: 14,
      maxzoom: 18,
      layout: { visibility: buildings3D ? 'visible' : 'none' },
      paint: {
        'fill-extrusion-color': buildingColorExpr,
        'fill-extrusion-height': [
          'interpolate',
          ['linear'],
          ['zoom'],
          14, 0,
          14.35, buildingHeightExpr,
        ],
        'fill-extrusion-base': buildingBaseExpr,
        'fill-extrusion-opacity': .88,
      },
    }, before)
  } catch (error) {
    close()
    throw error
  }
  return {bounds, minZoom: header.minZoom, maxZoom: header.maxZoom, setBuildings3D, close}
}

export interface TerrainDemArchiveHandle {
  sourceId: string
  bounds: [number, number, number, number]
  minZoom: number
  maxZoom: number
  encoding: 'terrarium' | 'mapbox'
  close: () => void
}

export async function openTerrainDemArchive(
  map: LibreMap,
  input: PMTilesInput,
  signal: AbortSignal,
): Promise<TerrainDemArchiveHandle> {
  const archive = openPMTilesArchive(input, 'retained-terrain-dem.pmtiles')
  const header = await archive.getHeader()
  signal.throwIfAborted()
  if (
    header.specVersion !== 3 ||
    (header.tileType !== TileType.Png && header.tileType !== TileType.Webp) ||
    header.minZoom > header.maxZoom
  ) {
    throw new Error('The retained terrain DEM archive is unsupported.')
  }
  let encoding: 'terrarium' | 'mapbox' = 'terrarium'
  try {
    const metadata = await archive.getMetadata() as { encoding?: string } | null
    if (metadata?.encoding === 'mapbox') encoding = 'mapbox'
  } catch {
    // Metadata read is optional; default to Terrarium RGB encoding.
  }
  signal.throwIfAborted()
  const bounds: [number, number, number, number] = [header.minLon, header.minLat, header.maxLon, header.maxLat]
  const scheme = `emaddem${crypto.randomUUID().replaceAll('-', '')}`
  const sourceId = 'retained-terrain-dem'
  const tileCache = createTerrainTileCache({maxConcurrent: 2, maxBytes: 8 * 1024 * 1024})
  const unregisterProtocol = registerTimeoutProtocol(
    scheme,
    async (url, protoSignal) => {
      const coords = url.slice(scheme.length + 3)
      const [z, x, y] = coords.split('/').map(Number)
      const tileSignal = AbortSignal.any([signal, protoSignal])
      const data = await tileCache.get(coords, async () => {
        const tile = await archive.getZxy(z, x, y, tileSignal)
        tileSignal.throwIfAborted()
        return tile?.data ?? new ArrayBuffer(0)
      })
      tileSignal.throwIfAborted()
      return {data}
    },
    {timeoutMs: 8000},
  )
  function close() {
    unregisterProtocol()
    tileCache.clear()
    if (!map.getStyle()) return
    try {
      if (map.getTerrain()?.source === sourceId) map.setTerrain(null)
    } catch {
      // Map instance may already be disposed during teardown.
    }
    if (map.getLayer('terrain-hillshade')) map.removeLayer('terrain-hillshade')
    if (map.getSource(sourceId)) map.removeSource(sourceId)
  }
  try {
    map.addSource(sourceId, {
      type: 'raster-dem',
      tiles: [`${scheme}://{z}/{x}/{y}`],
      bounds,
      minzoom: header.minZoom,
      maxzoom: header.maxZoom,
      tileSize: 256,
      encoding,
    })
  } catch (error) {
    close()
    throw error
  }
  return {
    sourceId,
    bounds,
    minZoom: header.minZoom,
    maxZoom: header.maxZoom,
    encoding,
    close,
  }
}
