import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import { Slider } from '@/components/ui/slider'
import { useAPI } from '@/lib/api'
import type { components } from '@/lib/openapi.generated'
import { useWorkspace } from '@/lib/workspaceContext'

type Release = components['schemas']['EnvironmentRelease']
export type FloodMappingReview = components['schemas']['FloodMappingReview']
export type FloodProduct = FloodMappingReview['floodMapping']['products'][number]

export interface ParsedUtcTimestamp {
  iso: string
  epochMs: number
  epochNs: bigint
}

export type ParseUtcResult =
  | { ok: true; value: ParsedUtcTimestamp }
  | { ok: false; error: string }

const UTC_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:([Zz])|([+-])(\d{2}):(\d{2}))?$/

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31
}

/**
 * Parse a UTC timestamp string strictly without JS Date calendar overflow.
 * Offset-free `YYYY-MM-DDTHH:mm` and `YYYY-MM-DDTHH:mm:ss(.sss)` strings are
 * interpreted as UTC; explicit `Z` and `±HH:MM` offsets are normalized to UTC.
 */
export function parseUtcTimestamp(
  raw: string,
  options?: { nowMs?: number; requireHistorical?: boolean; fieldLabel?: string },
): ParseUtcResult {
  const label = options?.fieldLabel ?? 'Timestamp'
  const requireHistorical = options?.requireHistorical ?? true
  const trimmed = raw.trim()
  if (!trimmed) {
    return {
      ok: false,
      error: `Enter ${label} in UTC (for example 2024-09-20T13:13:21Z).`,
    }
  }
  const match = UTC_TIMESTAMP_RE.exec(trimmed)
  if (!match) {
    return {
      ok: false,
      error: `${label} must use YYYY-MM-DDTHH:MM(:SS) in UTC or include a Z or ±HH:MM offset.`,
    }
  }

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] ? Number(match[6]) : 0
  const frac = match[7] ?? ''
  const sign = match[9]
  const offH = match[10] ? Number(match[10]) : 0
  const offM = match[11] ? Number(match[11]) : 0

  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return {
      ok: false,
      error: `${label} is not a valid calendar date.`,
    }
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return {
      ok: false,
      error: `${label} must use a valid 24-hour clock time (00:00:00–23:59:59).`,
    }
  }
  if (sign && (offH > 23 || offM > 59)) {
    return {
      ok: false,
      error: `${label} has an invalid UTC offset.`,
    }
  }

  const fracPadded = frac.padEnd(9, '0')
  const ms = Number(fracPadded.slice(0, 3))
  const subMsNanos = Number(fracPadded.slice(3, 9))

  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, ms)
  const localUtcMs = date.getTime()
  if (!Number.isFinite(localUtcMs)) {
    return {
      ok: false,
      error: `${label} is outside the supported date range.`,
    }
  }

  const offsetMinutes = sign ? (sign === '+' ? 1 : -1) * (offH * 60 + offM) : 0
  const epochMs = localUtcMs - offsetMinutes * 60_000
  if (!Number.isFinite(epochMs)) {
    return {
      ok: false,
      error: `${label} is outside the supported date range.`,
    }
  }

  const epochNs = BigInt(epochMs) * 1_000_000n + BigInt(subMsNanos)
  const nowMs = options?.nowMs ?? Date.now()
  const nowNs = BigInt(nowMs) * 1_000_000n
  if (requireHistorical && epochNs > nowNs) {
    return {
      ok: false,
      error: `${label} must be at or before the current UTC time.`,
    }
  }

  const baseIso = new Date(epochMs).toISOString()
  const iso =
    subMsNanos === 0
      ? baseIso
      : `${baseIso.slice(0, -1)}${fracPadded.slice(3, 9).replace(/0+$/, '')}Z`

  return { ok: true, value: { iso, epochMs, epochNs } }
}

/** Format an ISO/RFC3339 UTC timestamp for human-readable tabular display. */
export function formatUtcDisplay(value: string): string {
  const parsed = parseUtcTimestamp(value, { requireHistorical: false })
  if (!parsed.ok) {
    return value.replace('T', ' ').replace(/Z$/, ' UTC')
  }
  const normalized = parsed.value.iso
    .replace(/\.000Z$/, 'Z')
    .replace(/(\.\d*?[1-9])0+Z$/, '$1Z')
  return normalized.replace('T', ' ').replace(/Z$/, ' UTC')
}

/** Format an ISO/RFC3339 UTC timestamp cleanly for draft text inputs. */
export function formatUtcInput(value: string): string {
  const parsed = parseUtcTimestamp(value, { requireHistorical: false })
  if (!parsed.ok) return value
  return parsed.value.iso
    .replace(/\.000Z$/, 'Z')
    .replace(/(\.\d*?[1-9])0+Z$/, '$1Z')
}

export function UtcTime({ value }: { value: string }) {
  return (
    <time dateTime={value} dir="ltr" className="font-mono">
      {formatUtcDisplay(value)}
    </time>
  )
}

export interface FloodComparisonSnapshot {
  releaseId: string
  manifestSha256: string
  sourceId: string
  admissionId: string
  inputSha256: string
  activation: string
  cutoffA: ParsedUtcTimestamp
  cutoffB: ParsedUtcTimestamp
}

export interface VerifiedFloodComparison {
  review: FloodMappingReview
  cutoffA: string
  cutoffB: string
  cutoffAInstant: ParsedUtcTimestamp
  cutoffBInstant: ParsedUtcTimestamp
  presentAtBoth: FloodProduct[]
  deliveredBetween: FloodProduct[]
  orderedVersionIds: string[]
}

export type VerifyComparisonResult =
  | { ok: true; value: VerifiedFloodComparison }
  | { ok: false; error: string }

/**
 * Verify every provenance, cutoff, and subset invariant on a two-cutoff flood
 * review response, then partition delivered versions into A and B \ A.
 */
export function verifyAndPartitionFloodComparison(
  review: FloodMappingReview,
  snapshot: FloodComparisonSnapshot,
): VerifyComparisonResult {
  if (!review || typeof review !== 'object' || !review.floodMapping) {
    return { ok: false, error: 'The comparison response was malformed.' }
  }
  if (review.releaseId !== snapshot.releaseId) {
    return {
      ok: false,
      error: 'The comparison response belonged to a different environment release.',
    }
  }
  if (review.manifestSha256 !== snapshot.manifestSha256) {
    return {
      ok: false,
      error: 'The comparison response did not match the selected release manifest SHA-256.',
    }
  }
  if (review.sourceId !== snapshot.sourceId) {
    return {
      ok: false,
      error: 'The comparison response did not match the submitted source ID.',
    }
  }
  if (review.admissionId !== snapshot.admissionId) {
    return {
      ok: false,
      error: 'The comparison response did not match the reviewed admission ID.',
    }
  }
  if ((review.inputSha256 ?? '').toLowerCase() !== snapshot.inputSha256) {
    return {
      ok: false,
      error: 'The comparison response did not match the reviewed file SHA-256.',
    }
  }

  const mapping = review.floodMapping
  if (mapping.activation !== snapshot.activation) {
    return {
      ok: false,
      error: 'The comparison response did not match the requested activation code.',
    }
  }
  if (mapping.versionCoverage !== 'versions-in-supplied-response') {
    return {
      ok: false,
      error: 'The comparison response reported an unsupported version coverage.',
    }
  }

  const parsedCutoffB = parseUtcTimestamp(mapping.cutoff ?? '', {
    requireHistorical: false,
    fieldLabel: 'Response Cutoff B',
  })
  if (!parsedCutoffB.ok || parsedCutoffB.value.epochNs !== snapshot.cutoffB.epochNs) {
    return {
      ok: false,
      error: 'The comparison response Cutoff B timestamp did not match the requested cutoff.',
    }
  }

  if (typeof mapping.baselineCutoff !== 'string' || !mapping.baselineCutoff.trim()) {
    return {
      ok: false,
      error: 'The comparison response did not include Cutoff A baseline metadata.',
    }
  }
  const parsedCutoffA = parseUtcTimestamp(mapping.baselineCutoff, {
    requireHistorical: false,
    fieldLabel: 'Response Cutoff A',
  })
  if (!parsedCutoffA.ok || parsedCutoffA.value.epochNs !== snapshot.cutoffA.epochNs) {
    return {
      ok: false,
      error: 'The comparison response Cutoff A timestamp did not match the requested baseline.',
    }
  }

  if (!Array.isArray(mapping.products)) {
    return {
      ok: false,
      error: 'The comparison response returned an invalid product list.',
    }
  }
  if (!Array.isArray(mapping.baselineVersionIds)) {
    return {
      ok: false,
      error: 'The comparison response omitted baseline version IDs for Cutoff A.',
    }
  }

  const productEntries: Array<{ product: FloodProduct; deliveredNs: bigint }> = []
  const byVersionId = new Map<string, { product: FloodProduct; deliveredNs: bigint }>()

  for (const product of mapping.products) {
    if (!product || typeof product.versionId !== 'string' || !product.versionId.trim()) {
      return {
        ok: false,
        error: 'The comparison response contained a product with a missing version ID.',
      }
    }
    if (byVersionId.has(product.versionId)) {
      return {
        ok: false,
        error: 'The comparison response contained duplicate version IDs.',
      }
    }
    const delivered = parseUtcTimestamp(product.deliveredAt ?? '', {
      requireHistorical: false,
      fieldLabel: 'Product delivery time',
    })
    if (!delivered.ok || delivered.value.epochNs > parsedCutoffB.value.epochNs) {
      return {
        ok: false,
        error: 'The comparison response contained a version delivered after Cutoff B.',
      }
    }
    const entry = { product, deliveredNs: delivered.value.epochNs }
    byVersionId.set(product.versionId, entry)
    productEntries.push(entry)
  }

  const baselineSet = new Set<string>()
  for (const id of mapping.baselineVersionIds) {
    if (typeof id !== 'string' || !id.trim()) {
      return {
        ok: false,
        error: 'The comparison response contained an invalid baseline version ID.',
      }
    }
    if (baselineSet.has(id)) {
      return {
        ok: false,
        error: 'The comparison response contained duplicate baseline version IDs.',
      }
    }
    const matched = byVersionId.get(id)
    if (!matched) {
      return {
        ok: false,
        error: 'The comparison response baseline included a version absent from Cutoff B.',
      }
    }
    if (matched.deliveredNs > parsedCutoffA.value.epochNs) {
      return {
        ok: false,
        error: 'The comparison response baseline included a version delivered after Cutoff A.',
      }
    }
    baselineSet.add(id)
  }

  productEntries.sort((a, b) => {
    if (a.deliveredNs !== b.deliveredNs) {
      return a.deliveredNs < b.deliveredNs ? -1 : 1
    }
    return a.product.versionId.localeCompare(b.product.versionId)
  })

  const presentAtBoth: FloodProduct[] = []
  const deliveredBetween: FloodProduct[] = []
  for (const { product, deliveredNs } of productEntries) {
    if (baselineSet.has(product.versionId)) {
      presentAtBoth.push(product)
    } else {
      if (deliveredNs <= parsedCutoffA.value.epochNs) {
        return {
          ok: false,
          error:
            'The comparison response baseline omitted a version delivered at or before Cutoff A.',
        }
      }
      deliveredBetween.push(product)
    }
  }

  return {
    ok: true,
    value: {
      review,
      cutoffA: mapping.baselineCutoff,
      cutoffB: mapping.cutoff,
      cutoffAInstant: parsedCutoffA.value,
      cutoffBInstant: parsedCutoffB.value,
      presentAtBoth,
      deliveredBetween,
      orderedVersionIds: [...presentAtBoth, ...deliveredBetween].map(p => p.versionId),
    },
  }
}

/**
 * Predictably pick the nearest retained version ID when a focused row leaves
 * the comparison list, or `null` when no rows remain (focus comparison heading).
 */
export function findNearestRetainedFocusTarget(
  prevIds: string[],
  nextIds: string[],
  lostId: string,
): string | null {
  if (nextIds.length === 0) return null
  const nextSet = new Set(nextIds)
  if (nextSet.has(lostId)) return lostId

  const prevIndex = prevIds.indexOf(lostId)
  if (prevIndex === -1) return nextIds[0]

  for (let i = prevIndex + 1; i < prevIds.length; i += 1) {
    if (nextSet.has(prevIds[i])) return prevIds[i]
  }
  for (let i = prevIndex - 1; i >= 0; i -= 1) {
    if (nextSet.has(prevIds[i])) return prevIds[i]
  }
  return nextIds[Math.min(prevIndex, nextIds.length - 1)]
}

function mergeSortedTimestamps(existing: string[], incoming: string[]): string[] {
  const byNs = new Map<bigint, string>()
  for (const raw of [...existing, ...incoming]) {
    const parsed = parseUtcTimestamp(raw, { requireHistorical: false })
    if (parsed.ok && !byNs.has(parsed.value.epochNs)) {
      byNs.set(parsed.value.epochNs, formatUtcInput(parsed.value.iso))
    }
  }
  return Array.from(byNs.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, iso]) => iso)
}

export interface ValidatedFloodContext {
  sourceId: string
  admissionId: string
  inputSha256: string
  activation: string
  file: File
}

export interface FloodCutoffComparisonProps {
  release: Release
  formId: string
  /** Changes whenever release, source metadata, or selected file changes. */
  contextKey: string
  /** Optional delivery timestamps already returned for this exact file/source. */
  seededDeliveryTimestamps?: string[]
  /** Validates shared source/admission/SHA-256/activation/file inputs and focuses any invalid shared field. */
  validateSharedContext: () => ValidatedFloodContext | null
}

export function FloodCutoffComparison({
  release,
  formId,
  contextKey,
  seededDeliveryTimestamps = [],
  validateSharedContext,
}: FloodCutoffComparisonProps) {
  const api = useAPI()
  const { signal: workspaceSignal } = useWorkspace()
  const baseId = useId()

  const [draftCutoffA, setDraftCutoffA] = useState('')
  const [draftCutoffB, setDraftCutoffB] = useState('')
  const [fieldErrors, setFieldErrors] = useState<{ cutoffA?: string; cutoffB?: string }>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [applied, setApplied] = useState<VerifiedFloodComparison>()
  const [reviewedDeliveryTimestamps, setReviewedDeliveryTimestamps] = useState<string[]>([])
  const [sliderTarget, setSliderTarget] = useState<'A' | 'B'>('B')
  const [sliderIndex, setSliderIndex] = useState(0)
  const [sliderNote, setSliderNote] = useState('')

  const cutoffARef = useRef<HTMLInputElement>(null)
  const cutoffBRef = useRef<HTMLInputElement>(null)
  const resultsSectionRef = useRef<HTMLElement>(null)
  const resultsHeadingRef = useRef<HTMLHeadingElement>(null)

  const activeRequestRef = useRef<AbortController | null>(null)
  const requestSeqRef = useRef(0)
  const liveContextKeyRef = useRef(contextKey)
  const prevOrderedIdsRef = useRef<string[]>([])
  const lastFocusedVersionIdRef = useRef<string | null>(null)

  liveContextKeyRef.current = contextKey

  const deliveryTimeline = useMemo(
    () => mergeSortedTimestamps(seededDeliveryTimestamps, reviewedDeliveryTimestamps),
    [seededDeliveryTimestamps, reviewedDeliveryTimestamps],
  )

  const clampedSliderIndex = Math.min(sliderIndex, Math.max(0, deliveryTimeline.length - 1))

  // Abort any in-flight comparison and clear stale results when release, source, or file changes.
  useEffect(() => {
    activeRequestRef.current?.abort()
    activeRequestRef.current = null
    requestSeqRef.current += 1
    setBusy(false)
    setError('')
    setApplied(undefined)
    setReviewedDeliveryTimestamps([])
    setSliderIndex(0)
    setSliderNote('')
    prevOrderedIdsRef.current = []
    lastFocusedVersionIdRef.current = null
  }, [contextKey, release.id, release.manifestSha256])

  // Abort any in-flight comparison on unmount.
  useEffect(() => {
    return () => {
      activeRequestRef.current?.abort()
      activeRequestRef.current = null
    }
  }, [])

  // Move focus cleanly to the nearest retained version or comparison heading if a focused row leaves the list.
  useLayoutEffect(() => {
    const prevIds = prevOrderedIdsRef.current
    const nextIds = applied?.orderedVersionIds ?? []
    const focusedId = lastFocusedVersionIdRef.current
    prevOrderedIdsRef.current = nextIds

    if (!applied) {
      lastFocusedVersionIdRef.current = null
      return
    }

    const active = document.activeElement
    const lostFocusToBody =
      !active || active === document.body || active === document.documentElement
    const insideResults = Boolean(active && resultsSectionRef.current?.contains(active))

    if (focusedId && (lostFocusToBody || (!nextIds.includes(focusedId) && insideResults))) {
      const targetId = findNearestRetainedFocusTarget(prevIds, nextIds, focusedId)
      if (targetId) {
        const summaries = resultsSectionRef.current?.querySelectorAll<HTMLElement>(
          '[data-flood-version-id]',
        )
        const targetEl = summaries
          ? Array.from(summaries).find(el => el.dataset.floodVersionId === targetId)
          : undefined
        if (targetEl) {
          targetEl.focus()
          lastFocusedVersionIdRef.current = targetId
          return
        }
      }
      resultsHeadingRef.current?.focus()
      lastFocusedVersionIdRef.current = null
    }
  }, [applied])

  const draftsDifferFromApplied = useMemo(() => {
    if (!applied) return false
    const a = parseUtcTimestamp(draftCutoffA, { requireHistorical: false })
    const b = parseUtcTimestamp(draftCutoffB, { requireHistorical: false })
    if (!a.ok || !b.ok) return true
    return (
      a.value.epochNs !== applied.cutoffAInstant.epochNs ||
      b.value.epochNs !== applied.cutoffBInstant.epochNs
    )
  }, [applied, draftCutoffA, draftCutoffB])

  function applySliderDraft(nextIndex: number, committed: boolean) {
    if (deliveryTimeline.length === 0) return
    const safeIndex = Math.max(0, Math.min(nextIndex, deliveryTimeline.length - 1))
    const chosenIso = deliveryTimeline[safeIndex]
    setSliderIndex(safeIndex)
    if (sliderTarget === 'A') {
      setDraftCutoffA(chosenIso)
      setFieldErrors(prev => (prev.cutoffA ? { ...prev, cutoffA: undefined } : prev))
    } else {
      setDraftCutoffB(chosenIso)
      setFieldErrors(prev => (prev.cutoffB ? { ...prev, cutoffB: undefined } : prev))
    }
    setSliderNote(
      committed
        ? `Draft Cutoff ${sliderTarget} set locally to ${formatUtcDisplay(chosenIso)}. Select Compare cutoffs to apply.`
        : `Draft Cutoff ${sliderTarget}: ${formatUtcDisplay(chosenIso)} (not yet applied).`,
    )
  }

  function handleListKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return
    }
    const container = resultsSectionRef.current
    if (!container) return
    const summaries = Array.from(
      container.querySelectorAll<HTMLElement>('[data-flood-version-id]'),
    )
    const currentIndex = summaries.indexOf(event.currentTarget)
    if (currentIndex === -1 || summaries.length === 0) return

    event.preventDefault()
    let nextIndex = currentIndex
    if (event.key === 'ArrowDown') {
      nextIndex = Math.min(summaries.length - 1, currentIndex + 1)
    } else if (event.key === 'ArrowUp') {
      nextIndex = Math.max(0, currentIndex - 1)
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = summaries.length - 1
    }
    summaries[nextIndex]?.focus()
  }

  function handleRowBlur(event: FocusEvent<HTMLElement>) {
    const nextTarget = event.relatedTarget as Node | null
    if (!nextTarget) {
      // Keep lastFocusedVersionIdRef when focus drops without a target (for example on row removal).
      return
    }
    const nextRow = (nextTarget as HTMLElement).closest?.('[data-flood-row-id]')
    if (!nextRow || !resultsSectionRef.current?.contains(nextTarget)) {
      lastFocusedVersionIdRef.current = null
    }
  }

  async function submitComparison(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFieldErrors({})
    setError('')

    const shared = validateSharedContext()
    if (!shared) return

    const nowMs = Date.now()
    const parsedA = parseUtcTimestamp(draftCutoffA, {
      nowMs,
      requireHistorical: true,
      fieldLabel: 'Cutoff A (earlier baseline)',
    })
    if (!parsedA.ok) {
      setFieldErrors({ cutoffA: parsedA.error })
      cutoffARef.current?.focus()
      return
    }

    const parsedB = parseUtcTimestamp(draftCutoffB, {
      nowMs,
      requireHistorical: true,
      fieldLabel: 'Cutoff B (later cutoff)',
    })
    if (!parsedB.ok) {
      setFieldErrors({ cutoffB: parsedB.error })
      cutoffBRef.current?.focus()
      return
    }

    if (parsedA.value.epochNs > parsedB.value.epochNs) {
      setFieldErrors({
        cutoffB: 'Cutoff B (later cutoff) must be at or after Cutoff A (earlier baseline).',
      })
      if (document.activeElement === cutoffARef.current) {
        cutoffARef.current?.focus()
      } else {
        cutoffBRef.current?.focus()
      }
      return
    }

    // Supersede any prior in-flight comparison request.
    activeRequestRef.current?.abort()
    const controller = new AbortController()
    activeRequestRef.current = controller
    const seq = ++requestSeqRef.current

    const snapshotContextKey = liveContextKeyRef.current
    const snapshot: FloodComparisonSnapshot = {
      releaseId: release.id,
      manifestSha256: release.manifestSha256,
      sourceId: shared.sourceId,
      admissionId: shared.admissionId,
      inputSha256: shared.inputSha256,
      activation: shared.activation,
      cutoffA: parsedA.value,
      cutoffB: parsedB.value,
    }
    const fileSnapshot = shared.file

    const combinedSignal = AbortSignal.any([controller.signal, workspaceSignal])
    setBusy(true)

    try {
      const response = await api.reviewFloodMapping(
        snapshot.releaseId,
        {
          manifestSha256: snapshot.manifestSha256,
          sourceId: snapshot.sourceId,
          admissionId: snapshot.admissionId,
          inputSha256: snapshot.inputSha256,
          activation: snapshot.activation,
          knownAt: snapshot.cutoffB.iso,
          baselineKnownAt: snapshot.cutoffA.iso,
        },
        fileSnapshot,
        combinedSignal,
      )

      if (
        combinedSignal.aborted ||
        requestSeqRef.current !== seq ||
        liveContextKeyRef.current !== snapshotContextKey
      ) {
        return
      }

      const verified = verifyAndPartitionFloodComparison(response, snapshot)
      if (!verified.ok) {
        setApplied(undefined)
        setError(verified.error)
        return
      }

      setApplied(verified.value)
      setError('')
      setSliderNote('')
      const returnedDeliveries = verified.value.review.floodMapping.products.map(p => p.deliveredAt)
      if (returnedDeliveries.length > 0) {
        setReviewedDeliveryTimestamps(prev => mergeSortedTimestamps(prev, returnedDeliveries))
      }
    } catch (err) {
      if (
        combinedSignal.aborted ||
        requestSeqRef.current !== seq ||
        liveContextKeyRef.current !== snapshotContextKey
      ) {
        return
      }
      setApplied(undefined)
      setError(
        err instanceof Error
          ? err.message
          : 'The flood mapping comparison could not be completed.',
      )
    } finally {
      if (requestSeqRef.current === seq) {
        activeRequestRef.current = null
        setBusy(false)
      }
    }
  }

  const cutoffAInputId = `${baseId}-cutoff-a`
  const cutoffAErrorId = `${baseId}-cutoff-a-error`
  const cutoffBInputId = `${baseId}-cutoff-b`
  const cutoffBErrorId = `${baseId}-cutoff-b-error`
  const sliderLabelId = `${baseId}-slider-label`
  const sliderHelpId = `${baseId}-slider-help`

  return (
    <div className="space-y-3">
      <form id={formId} noValidate onSubmit={event => void submitComparison(event)} className="space-y-3">
        <div className="grid gap-2 sm:grid-cols-2">
          <div>
            <label htmlFor={cutoffAInputId} className="block text-sm font-medium text-ink">
              Cutoff A (earlier baseline)
            </label>
            <input
              ref={cutoffARef}
              id={cutoffAInputId}
              name="cutoffA"
              type="text"
              dir="ltr"
              spellCheck={false}
              autoComplete="off"
              placeholder="2024-09-20T13:13:20Z"
              className="atlas-field mt-1 font-mono"
              value={draftCutoffA}
              aria-invalid={fieldErrors.cutoffA ? true : undefined}
              aria-describedby={fieldErrors.cutoffA ? cutoffAErrorId : undefined}
              onChange={event => {
                setDraftCutoffA(event.target.value)
                if (fieldErrors.cutoffA || fieldErrors.cutoffB) {
                  setFieldErrors({})
                }
              }}
            />
            {fieldErrors.cutoffA && (
              <p
                id={cutoffAErrorId}
                role="alert"
                className="mt-1 text-xs font-medium text-[color:var(--emad-status-critical)]"
              >
                {fieldErrors.cutoffA}
              </p>
            )}
          </div>

          <div>
            <label htmlFor={cutoffBInputId} className="block text-sm font-medium text-ink">
              Cutoff B (later cutoff)
            </label>
            <input
              ref={cutoffBRef}
              id={cutoffBInputId}
              name="cutoffB"
              type="text"
              dir="ltr"
              spellCheck={false}
              autoComplete="off"
              placeholder="2024-09-20T13:13:21Z"
              className="atlas-field mt-1 font-mono"
              value={draftCutoffB}
              aria-invalid={fieldErrors.cutoffB ? true : undefined}
              aria-describedby={fieldErrors.cutoffB ? cutoffBErrorId : undefined}
              onChange={event => {
                setDraftCutoffB(event.target.value)
                if (fieldErrors.cutoffB) {
                  setFieldErrors(prev => ({ ...prev, cutoffB: undefined }))
                }
              }}
            />
            {fieldErrors.cutoffB && (
              <p
                id={cutoffBErrorId}
                role="alert"
                className="mt-1 text-xs font-medium text-[color:var(--emad-status-critical)]"
              >
                {fieldErrors.cutoffB}
              </p>
            )}
          </div>
        </div>

        <p className="text-xs text-ink-muted">
          Enter UTC timestamps (offset-free values are interpreted as UTC; explicit Z or ±HH:MM offsets are accepted). Cutoff A may equal Cutoff B.
        </p>

        {deliveryTimeline.length > 0 && (
          <div className="space-y-2 rounded-md border border-edge bg-panel-raised p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span id={sliderLabelId} className="text-xs font-semibold text-ink">
                Draft cutoff from reviewed delivery times
              </span>
              <div role="group" aria-label="Draft slider target cutoff" className="ux-tabs">
                <button
                  type="button"
                  aria-pressed={sliderTarget === 'A'}
                  onClick={() => setSliderTarget('A')}
                >
                  Target Cutoff A
                </button>
                <button
                  type="button"
                  aria-pressed={sliderTarget === 'B'}
                  onClick={() => setSliderTarget('B')}
                >
                  Target Cutoff B
                </button>
              </div>
            </div>

            {deliveryTimeline.length >= 2 ? (
              <div className="space-y-1">
                <Slider
                  value={clampedSliderIndex}
                  min={0}
                  max={deliveryTimeline.length - 1}
                  step={1}
                  ariaLabelledBy={sliderLabelId}
                  ariaDescribedBy={sliderHelpId}
                  getAriaValueText={index => {
                    const safe = Math.max(0, Math.min(index, deliveryTimeline.length - 1))
                    return formatUtcDisplay(deliveryTimeline[safe])
                  }}
                  onValueChange={nextIndex => applySliderDraft(nextIndex, false)}
                  onValueCommitted={finalIndex => applySliderDraft(finalIndex, true)}
                />
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted">
                  <UtcTime value={deliveryTimeline[0]} />
                  <span className="font-medium text-ink">
                    Selected: <UtcTime value={deliveryTimeline[clampedSliderIndex]} />
                  </span>
                  <UtcTime value={deliveryTimeline[deliveryTimeline.length - 1]} />
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2 text-xs text-ink-muted">
                <span>
                  Returned delivery time: <UtcTime value={deliveryTimeline[0]} />
                </span>
                <button
                  type="button"
                  className="ux-button"
                  onClick={() => applySliderDraft(0, true)}
                >
                  Use for draft Cutoff {sliderTarget}
                </button>
              </div>
            )}

            <p id={sliderHelpId} className="text-xs text-ink-muted">
              {sliderNote ||
                'Adjusting this control updates the draft cutoff locally without sending a request.'}
            </p>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <button
            className="ux-button"
            type="submit"
            data-primary="true"
            aria-busy={busy || undefined}
          >
            Compare cutoffs
          </button>
          {busy && <span className="text-xs text-ink-muted">Comparing cutoffs…</span>}
        </div>
      </form>

      {error && (
        <p
          role="alert"
          className="rounded border border-[color:var(--emad-status-critical)] bg-[color:var(--emad-wash-critical)] px-3 py-2 text-sm text-[color:var(--emad-status-critical)]"
        >
          {error}
        </p>
      )}

      {applied && (
        <section
          ref={resultsSectionRef}
          aria-label="Flood cutoff comparison results"
          className="space-y-3 rounded-md border border-edge bg-panel p-3"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h4
              ref={resultsHeadingRef}
              tabIndex={-1}
              className="text-sm font-semibold text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--emad-focus-light)]"
            >
              {applied.review.floodMapping.activation} · Cutoff comparison
            </h4>
            {draftsDifferFromApplied && (
              <span className="text-xs text-ink-muted">
                Draft cutoffs modified — select Compare cutoffs to refresh
              </span>
            )}
          </div>

          <dl className="grid gap-2 rounded border border-edge bg-panel-raised p-2 text-xs sm:grid-cols-2">
            <div>
              <dt className="font-semibold text-ink-muted">Applied Cutoff A (baseline)</dt>
              <dd className="mt-0.5 text-ink">
                <UtcTime value={applied.cutoffA} />
              </dd>
            </div>
            <div>
              <dt className="font-semibold text-ink-muted">Applied Cutoff B (later)</dt>
              <dd className="mt-0.5 text-ink">
                <UtcTime value={applied.cutoffB} />
              </dd>
            </div>
          </dl>

          <p role="status" className="text-sm text-ink">
            {applied.review.floodMapping.activation} · {applied.presentAtBoth.length} present at
            both cutoffs (by <UtcTime value={applied.cutoffA} />),{' '}
            {applied.deliveredBetween.length} delivered between cutoffs (by{' '}
            <UtcTime value={applied.cutoffB} />).
          </p>

          <p className="text-xs text-ink-muted">
            The history covers versions retained in this file. Use independent inspections for road
            access decisions.
          </p>

          {applied.review.floodMapping.products.length === 0 ? (
            <p className="rounded border border-edge bg-panel-raised px-3 py-2 text-sm text-ink">
              No delivered versions from this file by the selected cutoff.
            </p>
          ) : (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <h5 className="text-xs font-semibold tracking-wide text-ink-muted uppercase">
                  Present at both cutoffs ({applied.presentAtBoth.length})
                </h5>
                {applied.presentAtBoth.length === 0 ? (
                  <p className="text-xs text-ink-muted">
                    No versions from this file were delivered by Cutoff A.
                  </p>
                ) : (
                  <ol
                    aria-label="Present at both cutoffs"
                    className="max-h-72 space-y-2 overflow-auto"
                  >
                    {applied.presentAtBoth.map(product => (
                      <FloodVersionRow
                        key={product.versionId}
                        product={product}
                        onSummaryKeyDown={handleListKeyDown}
                        onRowFocus={id => {
                          lastFocusedVersionIdRef.current = id
                        }}
                        onRowBlur={handleRowBlur}
                      />
                    ))}
                  </ol>
                )}
              </div>

              <div className="space-y-1.5 border-s-2 border-[color:var(--emad-signal-teal)] ps-3">
                <h5 className="text-xs font-semibold tracking-wide text-ink-muted uppercase">
                  Delivered between cutoffs ({applied.deliveredBetween.length})
                </h5>
                {applied.deliveredBetween.length === 0 ? (
                  <p className="text-xs text-ink-muted">
                    No additional versions were delivered between Cutoff A and Cutoff B.
                  </p>
                ) : (
                  <ol
                    aria-label="Delivered between cutoffs"
                    className="max-h-72 space-y-2 overflow-auto"
                  >
                    {applied.deliveredBetween.map(product => (
                      <FloodVersionRow
                        key={product.versionId}
                        product={product}
                        onSummaryKeyDown={handleListKeyDown}
                        onRowFocus={id => {
                          lastFocusedVersionIdRef.current = id
                        }}
                        onRowBlur={handleRowBlur}
                      />
                    ))}
                  </ol>
                )}
              </div>
            </div>
          )}

          <details className="rounded border border-edge bg-panel-raised/50 px-2.5 py-1.5">
            <summary className="cursor-pointer text-xs font-semibold text-ink">
              Source and release evidence
            </summary>
            <div className="mt-2 space-y-1 text-xs text-ink">
              <p>
                {applied.review.attribution} · {applied.review.productVersion}
              </p>
              <p className="break-all">
                Source <code dir="ltr">{applied.review.sourceId}</code> · Coverage{' '}
                <code dir="ltr">{applied.review.floodMapping.versionCoverage}</code>
              </p>
              <p className="break-all">
                Input SHA-256 <code dir="ltr">{applied.review.inputSha256}</code>
              </p>
              <p className="break-all">
                Release SHA-256 <code dir="ltr">{applied.review.manifestSha256}</code>
              </p>
              <p className="break-all">
                Original admission <code dir="ltr">{applied.review.admissionId}</code> · Current
                admission <code dir="ltr">{applied.review.currentAdmissionId}</code>
              </p>
            </div>
          </details>
        </section>
      )}
    </div>
  )
}

function FloodVersionRow({
  product,
  onSummaryKeyDown,
  onRowFocus,
  onRowBlur,
}: {
  product: FloodProduct
  onSummaryKeyDown: (event: KeyboardEvent<HTMLElement>) => void
  onRowFocus: (versionId: string) => void
  onRowBlur: (event: FocusEvent<HTMLElement>) => void
}) {
  const typeLabel = product.type === 'DEL' ? 'Delineation' : 'Grading'
  return (
    <li>
      <details
        data-flood-row-id={product.versionId}
        onFocus={() => onRowFocus(product.versionId)}
        onBlur={onRowBlur}
        className="rounded border border-edge bg-panel-raised/40 px-2.5 py-1.5"
      >
        <summary
          data-flood-version-id={product.versionId}
          onKeyDown={onSummaryKeyDown}
          className="cursor-pointer text-sm font-medium text-ink"
        >
          <bdi dir="auto">{product.areaName}</bdi> · {typeLabel} · version {product.versionNumber}{' '}
          · <UtcTime value={product.deliveredAt} />
        </summary>
        <div className="mt-2 space-y-1 text-xs text-ink">
          <p>
            Product <code dir="ltr">{product.productId}</code> · version ID{' '}
            <code dir="ltr">{product.versionId}</code> · delivered{' '}
            <UtcTime value={product.deliveredAt} />
          </p>
          <p>
            Monitoring round {product.monitoringNumber} · area {product.areaNumber}
          </p>
          <ul className="space-y-0.5 ps-4">
            {product.sourceImages.map(image => (
              <li key={image.sourceImageId}>
                <bdi dir="auto">{image.sensor || image.sourceImageId}</bdi> ·{' '}
                {image.acquisitionAt ? (
                  <UtcTime value={image.acquisitionAt} />
                ) : (
                  'Acquisition time unavailable'
                )}
              </li>
            ))}
          </ul>
        </div>
      </details>
    </li>
  )
}
