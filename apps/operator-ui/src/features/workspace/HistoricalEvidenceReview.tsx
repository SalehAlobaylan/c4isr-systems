import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from 'react'
import { useAPI } from '@/lib/api'
import type { components } from '@/lib/openapi.generated'
import { useWorkspace } from '@/lib/workspaceContext'
import {
  FloodCutoffComparison,
  UtcTime,
  parseUtcTimestamp,
  type ValidatedFloodContext,
} from './FloodCutoffComparison'

type Release = components['schemas']['EnvironmentRelease']
type FloodReview = Awaited<ReturnType<ReturnType<typeof useAPI>['reviewFloodMapping']>>
type RadarReview = Awaited<ReturnType<ReturnType<typeof useAPI>['reviewRadarOutages']>>

const MAX_REVIEW_FILE_BYTES = 3 * 1024 * 1024
const SHA256_RE = /^[A-Fa-f0-9]{64}$/
const ACTIVATION_RE = /^[Ee][Mm][Ss][Rr][0-9]{1,8}$/
const COUNTRY_RE = /^[A-Za-z]{2}$/
const MAX_OUTAGE_SPAN_NS = BigInt(366 * 24 * 60 * 60) * 1_000_000_000n

type FieldErrorKey =
  | 'sourceId'
  | 'admissionId'
  | 'inputSha256'
  | 'activation'
  | 'knownAt'
  | 'country'
  | 'from'
  | 'toExclusive'
  | 'file'

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

export function HistoricalEvidenceReview({
  release,
  source,
}: {
  release: Release
  source: 'flood' | 'outages'
}) {
  const api = useAPI()
  const { signal: workspaceSignal } = useWorkspace()
  const baseId = useId()
  const flood = source === 'flood'
  const title = flood ? 'Copernicus flood mapping' : 'Historical Internet outage annotations'

  const [mode, setMode] = useState<'single' | 'compare'>('single')
  const [sourceId, setSourceId] = useState('')
  const [admissionId, setAdmissionId] = useState('')
  const [inputSha256, setInputSha256] = useState('')
  const [activation, setActivation] = useState('')
  const [knownAt, setKnownAt] = useState('')
  const [country, setCountry] = useState('SA')
  const [from, setFrom] = useState('')
  const [toExclusive, setToExclusive] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [fileNonce, setFileNonce] = useState(0)

  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FieldErrorKey, string>>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [review, setReview] = useState<FloodReview | RadarReview>()
  const [seededDeliveryTimestamps, setSeededDeliveryTimestamps] = useState<string[]>([])

  const sourceIdRef = useRef<HTMLInputElement>(null)
  const admissionIdRef = useRef<HTMLInputElement>(null)
  const inputSha256Ref = useRef<HTMLInputElement>(null)
  const activationRef = useRef<HTMLInputElement>(null)
  const knownAtRef = useRef<HTMLInputElement>(null)
  const countryRef = useRef<HTMLInputElement>(null)
  const fromRef = useRef<HTMLInputElement>(null)
  const toExclusiveRef = useRef<HTMLInputElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const activeRequestRef = useRef<AbortController | null>(null)
  const requestSeqRef = useRef(0)

  const contextKey = useMemo(
    () =>
      JSON.stringify([
        release.id,
        release.manifestSha256,
        sourceId.trim(),
        admissionId.trim(),
        inputSha256.trim().toLowerCase(),
        flood ? activation.trim().toUpperCase() : country.trim().toUpperCase(),
        fileNonce,
      ]),
    [
      release.id,
      release.manifestSha256,
      sourceId,
      admissionId,
      inputSha256,
      flood,
      activation,
      country,
      fileNonce,
    ],
  )
  const liveContextKeyRef = useRef(contextKey)
  liveContextKeyRef.current = contextKey

  // Abort any in-flight single-cutoff/outages request and reset stale outputs when context changes.
  useEffect(() => {
    activeRequestRef.current?.abort()
    activeRequestRef.current = null
    requestSeqRef.current += 1
    setBusy(false)
    setReview(undefined)
    setError('')
    setSeededDeliveryTimestamps([])
  }, [contextKey])

  // Abort on unmount.
  useEffect(() => {
    return () => {
      activeRequestRef.current?.abort()
      activeRequestRef.current = null
    }
  }, [])

  function clearFieldError(key: FieldErrorKey) {
    setFieldErrors(prev => (prev[key] ? { ...prev, [key]: undefined } : prev))
  }

  function setSingleFieldError(key: FieldErrorKey, message: string, ref: RefObject<HTMLInputElement | null>) {
    setFieldErrors({ [key]: message })
    ref.current?.focus()
  }

  function validateCommonFields(): {
    sourceId: string
    admissionId: string
    inputSha256: string
    file: File
  } | null {
    const trimmedSource = sourceId.trim()
    if (!trimmedSource || trimmedSource.length > 128) {
      setSingleFieldError('sourceId', 'Enter a source ID (1–128 characters).', sourceIdRef)
      return null
    }
    const trimmedAdmission = admissionId.trim()
    if (!trimmedAdmission || trimmedAdmission.length > 128) {
      setSingleFieldError(
        'admissionId',
        'Enter a reviewed admission ID (1–128 characters).',
        admissionIdRef,
      )
      return null
    }
    const trimmedHash = inputSha256.trim()
    if (!SHA256_RE.test(trimmedHash)) {
      setSingleFieldError(
        'inputSha256',
        'Enter the 64-character hexadecimal SHA-256 digest of the reviewed file.',
        inputSha256Ref,
      )
      return null
    }
    if (!file || file.size === 0 || file.size > MAX_REVIEW_FILE_BYTES) {
      setSingleFieldError('file', 'Choose a reviewed JSON file under 3 MiB.', fileRef)
      return null
    }
    return {
      sourceId: trimmedSource,
      admissionId: trimmedAdmission,
      inputSha256: trimmedHash.toLowerCase(),
      file,
    }
  }

  function validateFloodSharedContext(): ValidatedFloodContext | null {
    setFieldErrors({})
    const common = validateCommonFields()
    if (!common) return null

    const trimmedActivation = activation.trim()
    if (!ACTIVATION_RE.test(trimmedActivation)) {
      setSingleFieldError(
        'activation',
        'Enter a public activation code such as EMSR761.',
        activationRef,
      )
      return null
    }
    return {
      ...common,
      activation: trimmedActivation.toUpperCase(),
    }
  }

  async function submitSingleOrOutages(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFieldErrors({})
    setError('')

    const common = validateCommonFields()
    if (!common) return

    const nowMs = Date.now()
    let requestPayload:
      | {
          kind: 'flood'
          activation: string
          knownAt: string
          knownAtNs: bigint
        }
      | {
          kind: 'outages'
          country: string
          from: string
          toExclusive: string
        }

    if (flood) {
      const trimmedActivation = activation.trim()
      if (!ACTIVATION_RE.test(trimmedActivation)) {
        setSingleFieldError(
          'activation',
          'Enter a public activation code such as EMSR761.',
          activationRef,
        )
        return
      }
      const parsedKnownAt = parseUtcTimestamp(knownAt, {
        nowMs,
        requireHistorical: true,
        fieldLabel: 'Delivery cutoff in UTC',
      })
      if (!parsedKnownAt.ok) {
        setSingleFieldError('knownAt', parsedKnownAt.error, knownAtRef)
        return
      }
      requestPayload = {
        kind: 'flood',
        activation: trimmedActivation.toUpperCase(),
        knownAt: parsedKnownAt.value.iso,
        knownAtNs: parsedKnownAt.value.epochNs,
      }
    } else {
      const trimmedCountry = country.trim()
      if (!COUNTRY_RE.test(trimmedCountry)) {
        setSingleFieldError('country', 'Enter a two-letter country code (for example SA).', countryRef)
        return
      }
      const parsedFrom = parseUtcTimestamp(from, {
        nowMs,
        requireHistorical: true,
        fieldLabel: 'Interval start in UTC',
      })
      if (!parsedFrom.ok) {
        setSingleFieldError('from', parsedFrom.error, fromRef)
        return
      }
      const parsedTo = parseUtcTimestamp(toExclusive, {
        nowMs,
        requireHistorical: true,
        fieldLabel: 'Interval end in UTC, exclusive',
      })
      if (!parsedTo.ok) {
        setSingleFieldError('toExclusive', parsedTo.error, toExclusiveRef)
        return
      }
      if (parsedFrom.value.epochNs >= parsedTo.value.epochNs) {
        const message = 'Interval end in UTC must be strictly after interval start.'
        setFieldErrors({ toExclusive: message })
        if (document.activeElement === fromRef.current) {
          fromRef.current?.focus()
        } else {
          toExclusiveRef.current?.focus()
        }
        return
      }
      if (parsedTo.value.epochNs - parsedFrom.value.epochNs > MAX_OUTAGE_SPAN_NS) {
        setSingleFieldError(
          'toExclusive',
          'Outage review interval must not exceed 366 days.',
          toExclusiveRef,
        )
        return
      }
      requestPayload = {
        kind: 'outages',
        country: trimmedCountry.toUpperCase(),
        from: parsedFrom.value.iso,
        toExclusive: parsedTo.value.iso,
      }
    }

    activeRequestRef.current?.abort()
    const controller = new AbortController()
    activeRequestRef.current = controller
    const seq = ++requestSeqRef.current
    const snapshotContextKey = liveContextKeyRef.current
    const combinedSignal = AbortSignal.any([controller.signal, workspaceSignal])

    const queryCommon = {
      manifestSha256: release.manifestSha256,
      sourceId: common.sourceId,
      admissionId: common.admissionId,
      inputSha256: common.inputSha256,
    }

    setReview(undefined)
    setBusy(true)
    try {
      const result =
        requestPayload.kind === 'flood'
          ? await api.reviewFloodMapping(
              release.id,
              {
                ...queryCommon,
                activation: requestPayload.activation,
                knownAt: requestPayload.knownAt,
              },
              common.file,
              combinedSignal,
            )
          : await api.reviewRadarOutages(
              release.id,
              {
                ...queryCommon,
                country: requestPayload.country,
                from: requestPayload.from,
                toExclusive: requestPayload.toExclusive,
              },
              common.file,
              combinedSignal,
            )

      if (
        combinedSignal.aborted ||
        requestSeqRef.current !== seq ||
        liveContextKeyRef.current !== snapshotContextKey
      ) {
        return
      }

      if (
        result.releaseId !== release.id ||
        result.manifestSha256 !== release.manifestSha256 ||
        result.sourceId !== common.sourceId ||
        result.admissionId !== common.admissionId ||
        result.inputSha256.toLowerCase() !== common.inputSha256
      ) {
        setReview(undefined)
        setError('The review response did not match the selected release or source metadata.')
        return
      }

      if ('floodMapping' in result && requestPayload.kind === 'flood') {
        const returnedCutoff = parseUtcTimestamp(result.floodMapping.cutoff, {
          requireHistorical: false,
        })
        if (
          result.floodMapping.activation !== requestPayload.activation ||
          result.floodMapping.versionCoverage !== 'versions-in-supplied-response' ||
          !returnedCutoff.ok ||
          returnedCutoff.value.epochNs !== requestPayload.knownAtNs
        ) {
          setReview(undefined)
          setError('The flood review response did not match the requested activation or cutoff.')
          return
        }
        setSeededDeliveryTimestamps(result.floodMapping.products.map(p => p.deliveredAt))
      }

      setReview(result)
    } catch (err) {
      if (
        combinedSignal.aborted ||
        requestSeqRef.current !== seq ||
        liveContextKeyRef.current !== snapshotContextKey
      ) {
        return
      }
      setReview(undefined)
      setError(err instanceof Error ? err.message : 'The source file could not be reviewed.')
    } finally {
      if (requestSeqRef.current === seq) {
        activeRequestRef.current = null
        setBusy(false)
      }
    }
  }

  const singleFormId = `${baseId}-single-form`
  const compareFormId = `${baseId}-compare-form`
  const activeFormId = flood && mode === 'compare' ? compareFormId : singleFormId

  const fieldId = (key: FieldErrorKey) => `${baseId}-${key}`
  const errorId = (key: FieldErrorKey) => `${baseId}-${key}-error`

  return (
    <details>
      <summary>{title}</summary>
      <div className="mt-2 space-y-3">
        <div className="space-y-2">
          <div>
            <label htmlFor={fieldId('sourceId')} className="block">
              Source ID
            </label>
            <input
              ref={sourceIdRef}
              id={fieldId('sourceId')}
              form={activeFormId}
              name="sourceId"
              className="atlas-field"
              maxLength={128}
              value={sourceId}
              aria-invalid={fieldErrors.sourceId ? true : undefined}
              aria-describedby={fieldErrors.sourceId ? errorId('sourceId') : undefined}
              onChange={event => {
                setSourceId(event.target.value)
                clearFieldError('sourceId')
              }}
            />
            {fieldErrors.sourceId && (
              <p
                id={errorId('sourceId')}
                role="alert"
                className="mt-1 text-xs font-medium text-[color:var(--emad-status-critical)]"
              >
                {fieldErrors.sourceId}
              </p>
            )}
          </div>

          <div>
            <label htmlFor={fieldId('admissionId')} className="block">
              Reviewed admission ID
            </label>
            <input
              ref={admissionIdRef}
              id={fieldId('admissionId')}
              form={activeFormId}
              name="admissionId"
              className="atlas-field"
              maxLength={128}
              value={admissionId}
              aria-invalid={fieldErrors.admissionId ? true : undefined}
              aria-describedby={fieldErrors.admissionId ? errorId('admissionId') : undefined}
              onChange={event => {
                setAdmissionId(event.target.value)
                clearFieldError('admissionId')
              }}
            />
            {fieldErrors.admissionId && (
              <p
                id={errorId('admissionId')}
                role="alert"
                className="mt-1 text-xs font-medium text-[color:var(--emad-status-critical)]"
              >
                {fieldErrors.admissionId}
              </p>
            )}
          </div>

          <div>
            <label htmlFor={fieldId('inputSha256')} className="block">
              Reviewed file SHA-256
            </label>
            <input
              ref={inputSha256Ref}
              id={fieldId('inputSha256')}
              form={activeFormId}
              name="inputSha256"
              dir="ltr"
              spellCheck={false}
              className="atlas-field font-mono"
              value={inputSha256}
              aria-invalid={fieldErrors.inputSha256 ? true : undefined}
              aria-describedby={fieldErrors.inputSha256 ? errorId('inputSha256') : undefined}
              onChange={event => {
                setInputSha256(event.target.value)
                clearFieldError('inputSha256')
              }}
            />
            {fieldErrors.inputSha256 && (
              <p
                id={errorId('inputSha256')}
                role="alert"
                className="mt-1 text-xs font-medium text-[color:var(--emad-status-critical)]"
              >
                {fieldErrors.inputSha256}
              </p>
            )}
          </div>

          {flood && (
            <div>
              <label htmlFor={fieldId('activation')} className="block">
                Public activation code
              </label>
              <input
                ref={activationRef}
                id={fieldId('activation')}
                form={activeFormId}
                name="activation"
                dir="ltr"
                spellCheck={false}
                className="atlas-field"
                placeholder="EMSR761"
                value={activation}
                aria-invalid={fieldErrors.activation ? true : undefined}
                aria-describedby={fieldErrors.activation ? errorId('activation') : undefined}
                onChange={event => {
                  setActivation(event.target.value)
                  clearFieldError('activation')
                }}
              />
              {fieldErrors.activation && (
                <p
                  id={errorId('activation')}
                  role="alert"
                  className="mt-1 text-xs font-medium text-[color:var(--emad-status-critical)]"
                >
                  {fieldErrors.activation}
                </p>
              )}
            </div>
          )}

          <div>
            <label htmlFor={fieldId('file')} className="block">
              {flood ? 'Activation JSON' : 'Radar annotations JSON'}
            </label>
            <input
              ref={fileRef}
              id={fieldId('file')}
              form={activeFormId}
              name="file"
              type="file"
              className="atlas-field"
              accept=".json,application/json"
              aria-invalid={fieldErrors.file ? true : undefined}
              aria-describedby={fieldErrors.file ? errorId('file') : undefined}
              onChange={event => {
                setFile(event.target.files?.[0] ?? null)
                setFileNonce(n => n + 1)
                clearFieldError('file')
              }}
            />
            {file && (
              <p className="mt-1 text-xs text-ink-muted">
                Retained in session: <code dir="ltr">{file.name}</code> ({formatFileSize(file.size)})
              </p>
            )}
            {fieldErrors.file && (
              <p
                id={errorId('file')}
                role="alert"
                className="mt-1 text-xs font-medium text-[color:var(--emad-status-critical)]"
              >
                {fieldErrors.file}
              </p>
            )}
          </div>
        </div>

        {flood && (
          <div role="group" aria-label="Copernicus flood review mode" className="ux-tabs">
            <button
              type="button"
              aria-pressed={mode === 'single'}
              onClick={() => setMode('single')}
            >
              Single cutoff
            </button>
            <button
              type="button"
              aria-pressed={mode === 'compare'}
              onClick={() => {
                setFieldErrors(prev => ({ ...prev, knownAt: undefined }))
                setMode('compare')
              }}
            >
              Compare two cutoffs
            </button>
          </div>
        )}

        {flood && mode === 'compare' ? (
          <FloodCutoffComparison
            release={release}
            formId={compareFormId}
            contextKey={contextKey}
            seededDeliveryTimestamps={seededDeliveryTimestamps}
            validateSharedContext={validateFloodSharedContext}
          />
        ) : (
          <>
            <form
              id={singleFormId}
              noValidate
              onSubmit={event => void submitSingleOrOutages(event)}
              className="space-y-2"
            >
              {flood ? (
                <div>
                  <label htmlFor={fieldId('knownAt')} className="block">
                    Delivery cutoff in UTC
                  </label>
                  <input
                    ref={knownAtRef}
                    id={fieldId('knownAt')}
                    name="knownAt"
                    type="text"
                    dir="ltr"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="2024-09-21T10:00:00Z"
                    className="atlas-field font-mono"
                    value={knownAt}
                    aria-invalid={fieldErrors.knownAt ? true : undefined}
                    aria-describedby={fieldErrors.knownAt ? errorId('knownAt') : undefined}
                    onChange={event => {
                      setKnownAt(event.target.value)
                      setReview(undefined)
                      setError('')
                      clearFieldError('knownAt')
                    }}
                  />
                  {fieldErrors.knownAt && (
                    <p
                      id={errorId('knownAt')}
                      role="alert"
                      className="mt-1 text-xs font-medium text-[color:var(--emad-status-critical)]"
                    >
                      {fieldErrors.knownAt}
                    </p>
                  )}
                </div>
              ) : (
                <>
                  <div>
                    <label htmlFor={fieldId('country')} className="block">
                      Country code
                    </label>
                    <input
                      ref={countryRef}
                      id={fieldId('country')}
                      name="country"
                      dir="ltr"
                      className="atlas-field"
                      value={country}
                      aria-invalid={fieldErrors.country ? true : undefined}
                      aria-describedby={fieldErrors.country ? errorId('country') : undefined}
                      onChange={event => {
                        setCountry(event.target.value)
                        clearFieldError('country')
                      }}
                    />
                    {fieldErrors.country && (
                      <p
                        id={errorId('country')}
                        role="alert"
                        className="mt-1 text-xs font-medium text-[color:var(--emad-status-critical)]"
                      >
                        {fieldErrors.country}
                      </p>
                    )}
                  </div>

                  <div>
                    <label htmlFor={fieldId('from')} className="block">
                      Interval start in UTC
                    </label>
                    <input
                      ref={fromRef}
                      id={fieldId('from')}
                      name="from"
                      type="text"
                      dir="ltr"
                      spellCheck={false}
                      autoComplete="off"
                      placeholder="2024-09-20T00:00:00Z"
                      className="atlas-field font-mono"
                      value={from}
                      aria-invalid={fieldErrors.from ? true : undefined}
                      aria-describedby={fieldErrors.from ? errorId('from') : undefined}
                      onChange={event => {
                        setFrom(event.target.value)
                        setReview(undefined)
                        setError('')
                        clearFieldError('from')
                      }}
                    />
                    {fieldErrors.from && (
                      <p
                        id={errorId('from')}
                        role="alert"
                        className="mt-1 text-xs font-medium text-[color:var(--emad-status-critical)]"
                      >
                        {fieldErrors.from}
                      </p>
                    )}
                  </div>

                  <div>
                    <label htmlFor={fieldId('toExclusive')} className="block">
                      Interval end in UTC, exclusive
                    </label>
                    <input
                      ref={toExclusiveRef}
                      id={fieldId('toExclusive')}
                      name="toExclusive"
                      type="text"
                      dir="ltr"
                      spellCheck={false}
                      autoComplete="off"
                      placeholder="2024-09-21T00:00:00Z"
                      className="atlas-field font-mono"
                      value={toExclusive}
                      aria-invalid={fieldErrors.toExclusive ? true : undefined}
                      aria-describedby={
                        fieldErrors.toExclusive ? errorId('toExclusive') : undefined
                      }
                      onChange={event => {
                        setToExclusive(event.target.value)
                        setReview(undefined)
                        setError('')
                        clearFieldError('toExclusive')
                      }}
                    />
                    {fieldErrors.toExclusive && (
                      <p
                        id={errorId('toExclusive')}
                        role="alert"
                        className="mt-1 text-xs font-medium text-[color:var(--emad-status-critical)]"
                      >
                        {fieldErrors.toExclusive}
                      </p>
                    )}
                  </div>
                </>
              )}

              <button className="ux-button" type="submit" aria-busy={busy || undefined}>
                {busy ? 'Reviewing…' : 'Review evidence'}
              </button>
            </form>

            {error && (
              <p
                role="alert"
                className="rounded border border-[color:var(--emad-status-critical)] bg-[color:var(--emad-wash-critical)] px-3 py-2 text-sm text-[color:var(--emad-status-critical)]"
              >
                {error}
              </p>
            )}

            {review && (
              <section aria-label={`${title} results`} className="space-y-2">
                {'floodMapping' in review ? (
                  <FloodResults value={review.floodMapping} />
                ) : (
                  <RadarResults value={review.outages} />
                )}
                <details>
                  <summary>Source and release evidence</summary>
                  <p>
                    {review.attribution} · {review.productVersion}
                  </p>
                  <p className="break-all">
                    Input SHA-256 <code dir="ltr">{review.inputSha256}</code>
                  </p>
                  <p className="break-all">
                    Release SHA-256 <code dir="ltr">{review.manifestSha256}</code>
                  </p>
                  <p className="break-all">
                    Reviewed admission <code dir="ltr">{review.admissionId}</code> · Current
                    admission <code dir="ltr">{review.currentAdmissionId}</code>
                  </p>
                </details>
              </section>
            )}
          </>
        )}
      </div>
    </details>
  )
}

function FloodResults({ value }: { value: FloodReview['floodMapping'] }) {
  return (
    <>
      <p role="status">
        {value.activation} · {value.products.length} delivered versions in this file by{' '}
        <UtcTime value={value.cutoff} />
      </p>
      <p>
        The history covers versions retained in this file. Use independent inspections for road
        access decisions.
      </p>
      {value.products.length === 0 ? (
        <p>No delivered versions from this file by the selected cutoff.</p>
      ) : (
        <ul className="max-h-80 space-y-2 overflow-auto">
          {value.products.map(product => (
            <li key={product.versionId}>
              <details>
                <summary>
                  <bdi dir="auto">{product.areaName}</bdi> ·{' '}
                  {product.type === 'DEL' ? 'Delineation' : 'Grading'} · version{' '}
                  {product.versionNumber}
                </summary>
                <p>
                  Product {product.productId} · delivered <UtcTime value={product.deliveredAt} />
                </p>
                <p>
                  Monitoring round {product.monitoringNumber} · area {product.areaNumber}
                </p>
                <ul>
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
              </details>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function RadarResults({ value }: { value: RadarReview['outages'] }) {
  return (
    <>
      <p role="status">
        {value.country} · {value.annotations.length} outage annotations in this file
      </p>
      <p>
        Annotation availability at the time is unknown. Use the reported intervals as retrospective
        context.
      </p>
      <ul className="max-h-80 space-y-2 overflow-auto">
        {value.annotations.map(item => (
          <li key={item.id}>
            <strong>{item.providerType}</strong> · <UtcTime value={item.startAt} /> ·{' '}
            {item.endAt ? <UtcTime value={item.endAt} /> : 'End time unknown'}
          </li>
        ))}
      </ul>
    </>
  )
}
