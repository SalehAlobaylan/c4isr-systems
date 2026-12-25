import { useState } from 'react'
import { useTacticalAnnotations } from '@/stores/annotations'

export interface BriefingCardContext {
  title: string
  scopeName: string
  activeLayers: string[]
  beforeLabel?: string
  afterLabel?: string
  receiptDigests?: string[]
  excludeGoogleLayer3?: boolean
}

async function sha256Blob(blob: Blob): Promise<string> {
  if (!globalThis.crypto?.subtle) return ''
  const digest = await globalThis.crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Clean-room Map-View & Cross-Fleet Before/After Briefing Card exporter.
 * Composites the live MapLibre canvas with Alloy-Pearl header/footer stamps,
 * strips ephemeral Layer-3 Google overlays, and emits a C2PA-ready provenance
 * manifest alongside the PNG.
 */
export function BriefingCardExporter({ context }: { context: BriefingCardContext }) {
  const annotations = useTacticalAnnotations()
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')

  const exportCard = async (mode: 'map' | 'before-after') => {
    setBusy(true)
    setStatus('')
    try {
      const mapCanvas = document.querySelector<HTMLCanvasElement>('.maplibregl-canvas')
      const width = 1280
      const height = 820
      const headerH = 74
      const footerH = 112
      const bodyH = height - headerH - footerH

      const out = document.createElement('canvas')
      out.width = width
      out.height = height
      const ctx = out.getContext('2d')
      if (!ctx) throw new Error('Canvas 2D context unavailable')

      // Alloy Pearl balanced card frame
      ctx.fillStyle = '#f4f6f8'
      ctx.fillRect(0, 0, width, height)

      // Header bar
      ctx.fillStyle = '#18222c'
      ctx.fillRect(0, 0, width, headerH)
      ctx.fillStyle = '#f8fafc'
      ctx.font = '600 20px system-ui, -apple-system, sans-serif'
      ctx.fillText(
        mode === 'before-after'
          ? `EMAD CROSS-FLEET BRIEFING · ${context.scopeName}`
          : `EMAD MAP BRIEFING · ${context.scopeName}`,
        24,
        32,
      )
      ctx.fillStyle = '#cbd5e1'
      ctx.font = '13px ui-monospace, SFMono-Regular, monospace'
      const generatedAt = new Date().toISOString()
      ctx.fillText(
        `UTC ${generatedAt} · LAYERS: ${context.activeLayers.join(', ') || 'BASEMAP'} · ANNOTATIONS: ${annotations.length}`,
        24,
        56,
      )

      // Map snapshot body (clean-room: captures WebGL canvas only, never HTML Google Layer-3 cards)
      ctx.fillStyle = '#dce3ea'
      ctx.fillRect(0, headerH, width, bodyH)
      if (mapCanvas && mapCanvas.width > 0 && mapCanvas.height > 0) {
        if (mode === 'before-after') {
          const half = Math.floor(width / 2) - 2
          ctx.drawImage(mapCanvas, 0, 0, mapCanvas.width / 2, mapCanvas.height, 0, headerH, half, bodyH)
          ctx.drawImage(
            mapCanvas,
            mapCanvas.width / 2,
            0,
            mapCanvas.width / 2,
            mapCanvas.height,
            half + 4,
            headerH,
            half,
            bodyH,
          )
          ctx.fillStyle = '#18222c'
          ctx.fillRect(half, headerH, 4, bodyH)
          ctx.fillStyle = 'rgba(24,34,44,0.86)'
          ctx.fillRect(16, headerH + 14, 280, 28)
          ctx.fillRect(half + 20, headerH + 14, 280, 28)
          ctx.fillStyle = '#f8fafc'
          ctx.font = '600 12px ui-monospace, monospace'
          ctx.fillText(`BEFORE · ${context.beforeLabel ?? 'Baseline sensor'}`, 26, headerH + 32)
          ctx.fillText(`AFTER · ${context.afterLabel ?? 'Comparison sensor'}`, half + 30, headerH + 32)
        } else {
          ctx.drawImage(mapCanvas, 0, 0, mapCanvas.width, mapCanvas.height, 0, headerH, width, bodyH)
        }
      } else {
        ctx.fillStyle = '#475569'
        ctx.font = '15px system-ui, sans-serif'
        ctx.fillText('Live map canvas unavailable; metadata & provenance card generated.', 32, headerH + 48)
      }

      // North badge
      ctx.fillStyle = 'rgba(24,34,44,0.85)'
      ctx.fillRect(width - 64, headerH + 14, 48, 28)
      ctx.fillStyle = '#f8fafc'
      ctx.font = '700 13px ui-monospace, monospace'
      ctx.fillText('N ↑', width - 52, headerH + 33)

      // Provenance & Limitations Footer
      const fy = headerH + bodyH
      ctx.fillStyle = '#e8edf2'
      ctx.fillRect(0, fy, width, footerH)
      ctx.fillStyle = '#1e293b'
      ctx.font = '600 12px system-ui, sans-serif'
      ctx.fillText(
        'CLEAN-ROOM PROVENANCE: Ephemeral Layer-3 external place cards excluded. Public evidence, derived indicators and human annotations remain distinct.',
        24,
        fy + 28,
      )
      ctx.fillStyle = '#334155'
      ctx.font = '12px ui-monospace, monospace'
      const receipts = context.receiptDigests?.length ? context.receiptDigests.slice(0, 3).join(' · ') : 'Active map session'
      ctx.fillText(`RECEIPTS: ${receipts}`, 24, fy + 54)
      ctx.fillText(
        'LIMITATION: Algorithmic indicators and operator annotations are not verified causal attribution or administrative claims.',
        24,
        fy + 80,
      )

      const blob = await new Promise<Blob>((resolve, reject) =>
        out.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG export failed'))), 'image/png'),
      )
      const renderSha256 = await sha256Blob(blob)

      const stamp = generatedAt.slice(0, 19).replaceAll(':', '-')
      const pngUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = pngUrl
      a.download = `emad-${mode}-briefing-${stamp}.png`
      a.click()
      setTimeout(() => URL.revokeObjectURL(pngUrl), 1500)

      // Emit companion C2PA-ready Content Credentials manifest JSON
      const manifest = {
        schema: 'emad.briefing-card.v1',
        c2paReady: true,
        mode,
        title: context.title,
        scopeName: context.scopeName,
        generatedAt,
        renderSha256,
        cleanRoomRedaction: { googleLayer3Excluded: true },
        activeLayers: context.activeLayers,
        annotationCount: annotations.length,
        receiptDigests: context.receiptDigests ?? [],
        limitations: [
          'Public evidence, derived indicators and human annotations remain distinct.',
          'Ephemeral Layer-3 place cards are excluded from exported briefing graphics.',
        ],
      }
      const mBlob = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' })
      const mUrl = URL.createObjectURL(mBlob)
      const ma = document.createElement('a')
      ma.href = mUrl
      ma.download = `emad-${mode}-briefing-${stamp}.c2pa-manifest.json`
      ma.click()
      setTimeout(() => URL.revokeObjectURL(mUrl), 1500)

      setStatus(`Exported clean-room PNG + C2PA manifest (SHA-256 ${renderSha256.slice(0, 12)}…).`)
    } catch (e) {
      setStatus(e instanceof Error ? e.message : 'Briefing card export failed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="map-inset-card space-y-2">
      <div className="map-panel-section-head">
        <h3>Clean-room briefing cards</h3>
      </div>
      <p className="ux-muted">
        Exports an Alloy-Pearl PNG + C2PA-ready provenance manifest with ephemeral Layer-3 Google cards automatically
        excluded.
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="ux-button"
          disabled={busy}
          onClick={() => void exportCard('map')}
        >
          {busy ? 'Rendering…' : 'Export map briefing PNG'}
        </button>
        <button
          type="button"
          className="ux-button"
          disabled={busy}
          onClick={() => void exportCard('before-after')}
        >
          Export Before/After card
        </button>
      </div>
      {status && (
        <p role="status" className="ux-muted font-mono text-xs">
          {status}
        </p>
      )}
    </div>
  )
}
