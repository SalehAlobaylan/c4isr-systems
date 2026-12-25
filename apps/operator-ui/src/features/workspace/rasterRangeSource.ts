/**
 * Authenticated HTTP 206 Partial Content byte-range source for EMAD RasterStore
 * artifacts (COGs and Raster PMTiles served from /api/v1/artifacts/{id}/content).
 * Enforces ETag consistency via If-Range so partial tile reads can never splice
 * bytes across two different retained objects.
 */
export interface RangeReadResult {
  bytes: ArrayBuffer
  etag: string
  totalBytes: number
  start: number
  end: number
}

export class ArtifactRangeSource {
  private readonly url: string
  private readonly headers: () => HeadersInit
  private etag: string | null = null

  constructor(artifactId: string, apiBase: string, headers: () => HeadersInit) {
    this.url = `${apiBase.replace(/\/$/, '')}/artifacts/${encodeURIComponent(artifactId)}/content`
    this.headers = headers
  }

  getKey(): string {
    return this.url
  }

  async getBytes(offset: number, length: number, signal?: AbortSignal): Promise<RangeReadResult> {
    if (offset < 0 || length <= 0) {
      throw new Error('Invalid byte range requested')
    }
    const end = offset + length - 1
    const reqHeaders = new Headers(this.headers())
    reqHeaders.set('Range', `bytes=${offset}-${end}`)
    if (this.etag) {
      reqHeaders.set('If-Range', this.etag)
    }
    const response = await fetch(this.url, {
      method: 'GET',
      headers: reqHeaders,
      signal,
      cache: 'no-store',
    })
    if (response.status !== 206 && response.status !== 200) {
      throw new Error(`Artifact range read failed (HTTP ${response.status})`)
    }
    const nextTag = response.headers.get('ETag') ?? ''
    if (this.etag && nextTag && this.etag !== nextTag) {
      throw new Error('Artifact ETag changed during range read')
    }
    if (nextTag) this.etag = nextTag

    const contentRange = response.headers.get('Content-Range') ?? ''
    const totalMatch = /\/(\d+)$/.exec(contentRange)
    const bytes = await response.arrayBuffer()
    const totalBytes = totalMatch ? Number(totalMatch[1]) : bytes.byteLength

    return {
      bytes,
      etag: this.etag ?? '',
      totalBytes,
      start: offset,
      end: offset + bytes.byteLength - 1,
    }
  }
}

export const EMAD_COG_PROTOCOL = 'emad-cog'

let registeredCogProtocol = false

export function isCogRasterOverlay(url: string): boolean {
  return url.startsWith(`${EMAD_COG_PROTOCOL}://`) || url.endsWith('.cog.tif')
}

/**
 * Registers the `emad-cog://` custom MapLibre protocol backed by authenticated
 * HTTP 206 Partial Content byte-range reads against `/api/v1/artifacts/{id}/content`.
 * Breaks the 256x256 JSON array limit for `emad.raster-window.v2` COG artifacts
 * without requiring an external tile server.
 */
export function registerEmadCogProtocol(
  maplibre: {
    addProtocol: (
      name: string,
      fn: (
        params: { url: string },
        abortController: AbortController,
      ) => Promise<{ data: ArrayBuffer }>,
    ) => void
  },
  apiBase: string,
  headers: () => HeadersInit,
): void {
  if (registeredCogProtocol) return
  const sources = new Map<string, ArtifactRangeSource>()
  maplibre.addProtocol(EMAD_COG_PROTOCOL, async (params, abortController) => {
    const raw = params.url.slice(`${EMAD_COG_PROTOCOL}://`.length)
    const [artifactId, rangePart] = raw.split('/')
    let src = sources.get(artifactId)
    if (!src) {
      src = new ArtifactRangeSource(artifactId, apiBase, headers)
      sources.set(artifactId, src)
    }
    const [startStr, lenStr] = (rangePart ?? '0-65536').split('-')
    const offset = Math.max(0, Number(startStr) || 0)
    const length = Math.max(1024, Math.min(4 * 1024 * 1024, Number(lenStr) || 65536))
    const result = await src.getBytes(offset, length, abortController.signal)
    return { data: result.bytes }
  })
  registeredCogProtocol = true
}
