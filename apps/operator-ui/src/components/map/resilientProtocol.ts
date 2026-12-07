import maplibregl from 'maplibre-gl'

export interface ResilientProtocolOptions {
  timeoutMs?: number
  emptyOnTimeout?: boolean
}

export function registerTimeoutProtocol(
  scheme: string,
  loader: (url: string, signal: AbortSignal) => Promise<{ data: ArrayBuffer }>,
  options?: ResilientProtocolOptions,
): () => void {
  const timeoutMs = Math.max(500, options?.timeoutMs ?? 6000)
  const emptyOnTimeout = options?.emptyOnTimeout ?? false

  maplibregl.addProtocol(scheme, async ({ url }, abort) => {
    const timerController = new AbortController()
    const timer = setTimeout(() => timerController.abort(new Error(`Protocol timeout (${timeoutMs}ms)`)), timeoutMs)
    const combined = AbortSignal.any([abort.signal, timerController.signal])
    try {
      const result = await loader(url, combined)
      combined.throwIfAborted()
      return result
    } catch (error) {
      if (emptyOnTimeout && timerController.signal.aborted && !abort.signal.aborted) {
        return { data: new ArrayBuffer(0) }
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  })

  return () => {
    maplibregl.removeProtocol(scheme)
  }
}
