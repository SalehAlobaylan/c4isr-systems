import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useAPI } from '@/lib/api'
import type { components } from '@/lib/openapi.generated'
import { useWorkspace } from '@/lib/workspaceContext'

type Release = components['schemas']['EnvironmentRelease']

interface CandidateSource {
  key: string
  label: string
  sourceId: string
  admissionId: string
}

async function computeFileSha256(file: File): Promise<string> {
  if (!globalThis.crypto?.subtle) return ''
  const buffer = await file.arrayBuffer()
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

function releaseCandidates(release: Release): CandidateSource[] {
  const seen = new Set<string>()
  const out: CandidateSource[] = []
  const manifest = release.manifest as Record<string, unknown> | undefined
  const rawList = [
    ...(Array.isArray(manifest?.sources) ? manifest.sources : []),
    ...(Array.isArray(manifest?.inputs) ? manifest.inputs : []),
    ...(Array.isArray(manifest?.layers) ? manifest.layers : []),
  ]
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const sourceId = typeof rec.sourceId === 'string' ? rec.sourceId : typeof rec.source_id === 'string' ? rec.source_id : ''
    const admissionId = typeof rec.admissionId === 'string' ? rec.admissionId : typeof rec.admission_id === 'string' ? rec.admission_id : ''
    if (!sourceId) continue
    const key = `${sourceId}:${admissionId}`
    if (seen.has(key)) continue
    seen.add(key)
    const name = typeof rec.name === 'string' ? rec.name : typeof rec.label === 'string' ? rec.label : sourceId
    out.push({ key, label: admissionId ? `${name} · ${admissionId.slice(0, 12)}` : name, sourceId, admissionId })
  }
  return out
}

export interface RetainedEvidenceFieldsProps {
  release: Release
  shaLabel?: string
  fileLabel: string
  includeSha256?: boolean
  onValuesChange?: (next: { sourceId: string; admissionId: string; inputSha256: string; file?: File }) => void
}

/**
 * Shared 1-click retained source/admission selector with automatic browser-side
 * SHA-256 digest computation on file selection. Keeps standard named form inputs
 * mounted so both manual overrides and existing form-based workflows continue to work.
 */
export function RetainedEvidenceFields({
  release,
  shaLabel = 'Reviewed file SHA-256',
  fileLabel,
  includeSha256 = true,
  onValuesChange,
}: RetainedEvidenceFieldsProps) {
  const api = useAPI()
  const { prefix, session } = useWorkspace()
  const [sourceId, setSourceId] = useState('')
  const [admissionId, setAdmissionId] = useState('')
  const [inputSha256, setInputSha256] = useState('')
  const [selectedFile, setSelectedFile] = useState<File | undefined>()
  const [hashing, setHashing] = useState(false)

  const canReadSources = session.permissions.includes('sources.read')
  const sourcesQuery = useQuery({
    queryKey: [...prefix, 'retained-evidence-sources'],
    queryFn: () => api.listSources(),
    enabled: canReadSources,
    staleTime: 60_000,
  })

  const candidates = useMemo(() => {
    const list = releaseCandidates(release)
    const seen = new Set(list.map((c) => c.key))
    const rawItems = (sourcesQuery.data as { items?: Array<{ id: string; name?: string }> } | undefined)?.items ?? []
    for (const s of rawItems) {
      const key = `${s.id}:`
      if (!seen.has(key)) {
        seen.add(key)
        list.push({ key, label: s.name ? `${s.name} (${s.id})` : s.id, sourceId: s.id, admissionId: '' })
      }
    }
    return list
  }, [release, sourcesQuery.data])

  const emit = (nextSource: string, nextAdmission: string, nextSha: string, nextFile: File | undefined) => {
    onValuesChange?.({ sourceId: nextSource, admissionId: nextAdmission, inputSha256: nextSha, file: nextFile })
  }

  const handleCandidatePick = (key: string) => {
    const match = candidates.find((c) => c.key === key)
    if (!match) return
    const nextAdmission = match.admissionId || admissionId
    setSourceId(match.sourceId)
    setAdmissionId(nextAdmission)
    emit(match.sourceId, nextAdmission, inputSha256, selectedFile)
  }

  const handleFileChange = async (file: File | undefined) => {
    setSelectedFile(file)
    if (!file || !includeSha256) {
      emit(sourceId, admissionId, inputSha256, file)
      return
    }
    setHashing(true)
    try {
      const digest = await computeFileSha256(file)
      if (digest) {
        setInputSha256(digest)
        emit(sourceId, admissionId, digest, file)
      } else {
        emit(sourceId, admissionId, inputSha256, file)
      }
    } finally {
      setHashing(false)
    }
  }

  return (
    <div className="space-y-2">
      {candidates.length > 0 && (
        <label className="block">
          Retained source preset
          <select
            className="atlas-field"
            defaultValue=""
            onChange={(e) => handleCandidatePick(e.target.value)}
          >
            <option value="">Choose a retained source to auto-fill…</option>
            {candidates.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="block">
        {fileLabel}
        <input
          name="file"
          type="file"
          className="atlas-field"
          accept=".json,application/json"
          onChange={(e) => void handleFileChange(e.target.files?.[0])}
          required
        />
      </label>
      {includeSha256 && (hashing || inputSha256) && (
        <p className="ux-muted font-mono text-xs" role="status">
          {hashing ? 'Computing file SHA-256…' : `Auto-verified SHA-256: ${inputSha256.slice(0, 16)}…`}
        </p>
      )}
      <details open={!sourceId || !admissionId || (includeSha256 && !inputSha256)}>
        <summary className="cursor-pointer text-xs ux-muted">
          Source, admission &amp; digest identity (manual override)
        </summary>
        <div className="space-y-2 pt-2">
          <label className="block">
            Source ID
            <input
              name="sourceId"
              className="atlas-field"
              value={sourceId}
              onChange={(e) => {
                setSourceId(e.target.value)
                emit(e.target.value, admissionId, inputSha256, selectedFile)
              }}
              maxLength={128}
              required
            />
          </label>
          <label className="block">
            Reviewed admission ID
            <input
              name="admissionId"
              className="atlas-field"
              value={admissionId}
              onChange={(e) => {
                setAdmissionId(e.target.value)
                emit(sourceId, e.target.value, inputSha256, selectedFile)
              }}
              maxLength={128}
              required
            />
          </label>
          {includeSha256 && (
            <label className="block">
              {shaLabel}
              <input
                name="inputSha256"
                className="atlas-field font-mono"
                pattern="[A-Fa-f0-9]{64}"
                value={inputSha256}
                onChange={(e) => {
                  setInputSha256(e.target.value)
                  emit(sourceId, admissionId, e.target.value, selectedFile)
                }}
                required
              />
            </label>
          )}
        </div>
      </details>
    </div>
  )
}
