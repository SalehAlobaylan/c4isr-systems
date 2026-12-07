import { SideSheet } from '@/features/workspace/SideSheet'
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { WorkbenchLink as Link, useWorkbenchRoute } from '@/features/workspace/WorkbenchContext'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createAPI } from '@/lib/api'
import { RuntimeSimAssetCatalog } from '@/features/simulation/RuntimeSimAssetCatalog'
const ModelThumbnail=lazy(()=>import('@/features/simulation/ModelThumbnail').then(m=>({default:m.ModelThumbnail})))
import { useWorkspace } from '@/lib/workspaceContext'
const field = 'block min-h-10 w-full min-w-0 rounded border border-edge bg-panel px-3 py-2'
const button = 'min-h-10 rounded border border-edge px-3 py-2 disabled:opacity-50'
const sha256 = async (b: ArrayBuffer) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((v) => v.toString(16).padStart(2, '0')).join('')
type StagedBundleSummary = {
  expectedSha256: string
  profileId: string
  triangles: number
  bytes: number
  decodedTexturePixels: number
  removedExtensions: string[]
  boundsM: string
}
export function SimulationAssetsPage() {
 const { session, prefix, signal,select } = useWorkspace(), cache = useQueryClient()
 const {search,navigate,host} = useWorkbenchRoute('/simulation-assets')
 const api = useMemo(() => createAPI({ workspaceId: session.resource.workspaceId, environmentId: session.resource.environmentId, partition: 'EXERCISE_INPUT' }, signal), [session.resource.workspaceId, session.resource.environmentId, signal])
 // This authoring API uses an explicit input resource and its own permission
 // check. A COP permission never grants access to hidden authoring assets.
 const root = [...prefix, 'simulation-authoring', 'EXERCISE_INPUT']
 const checkAuthorAccess = session.productProfile !== 'map'
 const auth = useQuery({ queryKey: [...root, 'authorization'], queryFn: () => api.getCurrentOperator(), retry: false, enabled: checkAuthorAccess })
 const canOperationalRead = session.permissions.includes('operational.read')
 const allowed = checkAuthorAccess && auth.data?.resource.partition === 'EXERCISE_INPUT' && auth.data.permissions.includes('sim.scenarios.author')
 useEffect(()=>{if(allowed&&session.resource.partition!=='EXERCISE_INPUT')void select({workspaceId:session.resource.workspaceId,environmentId:session.resource.environmentId,partition:'EXERCISE_INPUT'},true)},[allowed,session.resource,select])
 const uploads = useQuery({ queryKey: [...root, 'uploads'], queryFn: () => api.listSimulationUploads(), enabled: allowed, refetchInterval: 3000 })
 const models = useQuery({ queryKey: [...root, 'models'], queryFn: () => api.listSimulationModels(), enabled: allowed, refetchInterval: 3000 })
 const templates = useQuery({ queryKey: [...root, 'templates'], queryFn: () => api.listSimulationTemplates(), enabled: allowed })
 const environments = useQuery({ queryKey: [...root, 'environments'], queryFn: () => api.listSimulationEnvironments(), enabled: allowed })
 const selected = useQuery({ queryKey: [...root, 'model', search.model], queryFn: () => api.getSimulationModel(search.model!), enabled: allowed && !!search.model })
 const attempts = useQuery({ queryKey: [...root, 'attempts', search.upload, uploads.dataUpdatedAt], queryFn: () => api.listSimulationImportAttempts(search.upload!), enabled: allowed && !!search.upload })
 const [admitOpen, setAdmitOpen] = useState(false),[view,setView]=useState<'models'|'catalog'|'definitions'|'imports'>('models')
 const [modelSearch,setModelSearch]=useState('')
 const [error, setError] = useState(''), [busy, setBusy] = useState(false), [file, setFile] = useState<File | null>(null)
 const [stagedBundle, setStagedBundle] = useState<StagedBundleSummary | null>(null)
 const [name, setName] = useState(''), [kind, setKind] = useState<'MODEL' | 'SOURCE' | 'ENGINE_VARIANT'>('MODEL'), [sourceFile, setSourceFile] = useState('')
 const [source, setSource] = useState(''), [provenance, setProvenance] = useState(''), [licenseID, setLicenseID] = useState(''), [terms, setTerms] = useState(''), [attribution, setAttribution] = useState(''), [basis, setBasis] = useState(''), [rights, setRights] = useState(false), [redistribute, setRedistribute] = useState(false)
 const [sourceVersion, setSourceVersion] = useState('1')
 const [engine, setEngine] = useState(''), [engineBuild, setEngineBuild] = useState('')
 const [templateName, setTemplateName] = useState(''), [behavior, setBehavior] = useState<'STATIC' | 'WAYPOINT_KINEMATIC'>('STATIC'), [speed, setSpeed] = useState('0'), [limits, setLimits] = useState('')
 const [envName, setEnvName] = useState(''), [lng, setLng] = useState(''), [lat, setLat] = useState(''), [height, setHeight] = useState(''), [envProvenance, setEnvProvenance] = useState('')
 const model = selected.data
 const loadModel=useCallback((id:string)=>api.downloadSimulationAsset(id),[api])
 const act = async (fn: () => Promise<unknown>) => { setBusy(true); setError(''); try { await fn(); if (!signal.aborted) await cache.invalidateQueries({ queryKey: root }) } catch (e) { if (!signal.aborted) setError(e instanceof Error ? e.message : 'The asset operation could not finish.') } finally { if (!signal.aborted) setBusy(false) } }
 const download = (fn: () => Promise<Blob>, filename: string) => act(async () => { const blob = await fn(); if (signal.aborted) return; const url = URL.createObjectURL(blob), a = document.createElement('a'); a.href = url; a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000) })
 const loadStagedBundle = async (bundleFile: File | null) => {
  if (!bundleFile) { setStagedBundle(null); return }
  try {
   const parsed = JSON.parse(await bundleFile.text()) as {
    schema?: string
    normalization?: { profileId?: string; outputSha256?: string; outputBytes?: number; removedExtensions?: string[] }
    validation?: { triangles?: number; decodedTexturePixels?: number; bounds?: { min?: number[]; max?: number[] } }
    uploadInputTemplate?: {
     name?: string; sourceVersion?: string; sourceReference?: string; provenance?: string
     license?: { licenseId?: string; termsUrl?: string; attribution?: string; legalBasis?: string; allowRedistribution?: boolean }
    }
   }
   if (parsed.schema !== 'emad.asset-authoring-bundle.v1' || !parsed.uploadInputTemplate) {
    throw new Error('Select a valid emad.asset-authoring-bundle.v1 bundle.json generated by @emad/asset-pipeline.')
   }
   const tpl = parsed.uploadInputTemplate
   const lic = tpl.license
   setKind('MODEL')
   if (tpl.name) setName(tpl.name)
   if (tpl.sourceVersion) setSourceVersion(tpl.sourceVersion)
   if (tpl.sourceReference) setSource(tpl.sourceReference)
   if (tpl.provenance) setProvenance(tpl.provenance)
   if (lic?.licenseId) setLicenseID(lic.licenseId)
   if (lic?.termsUrl) setTerms(lic.termsUrl)
   if (lic?.attribution) setAttribution(lic.attribution)
   if (lic?.legalBasis) setBasis(lic.legalBasis)
   setRedistribute(Boolean(lic?.allowRedistribution))
   setRights(false) // Human author must explicitly confirm rights after reviewing bundle metadata
   const min = parsed.validation?.bounds?.min ?? [0, 0, 0]
   const max = parsed.validation?.bounds?.max ?? [0, 0, 0]
   setStagedBundle({
    expectedSha256: parsed.normalization?.outputSha256 ?? '',
    profileId: parsed.normalization?.profileId ?? 'unknown',
    triangles: parsed.validation?.triangles ?? 0,
    bytes: parsed.normalization?.outputBytes ?? 0,
    decodedTexturePixels: parsed.validation?.decodedTexturePixels ?? 0,
    removedExtensions: parsed.normalization?.removedExtensions ?? [],
    boundsM: [0, 1, 2].map((i) => ((max[i] ?? 0) - (min[i] ?? 0)).toFixed(2)).join(' × ') + ' m',
   })
   setError('')
  } catch (e) {
   setStagedBundle(null)
   setError(e instanceof Error ? e.message : 'Could not parse staged bundle.json.')
  }
 }
 const upload = () => act(async () => {
  if (!file || file.size < 1 || file.size > 16 * 1024 * 1024 || !rights) throw new Error('Choose a file of at most 16 MiB and confirm the reviewed storage/simulation rights.')
  if (kind === 'MODEL' && !/\.(glb|gltf)$/i.test(file.name)) throw new Error('Choose a self-contained .glb or .gltf model.')
  const bytes = await file.arrayBuffer(), sha = await sha256(bytes)
  if (kind === 'MODEL' && stagedBundle?.expectedSha256 && sha !== stagedBundle.expectedSha256) {
   throw new Error(`Selected model SHA-256 (${sha.slice(0, 12)}…) does not match staged bundle.json (${stagedBundle.expectedSha256.slice(0, 12)}…). Select the matching normalized model.glb.`)
  }
  const license = kind === 'ENGINE_VARIANT' && model ? model.upload.license : { id: licenseID, licenseId: licenseID, termsUrl: terms, attribution, legalBasis: basis, allowStorage: true, allowSimulation: true, allowRedistribution: redistribute, archivePermission: 'perpetual' }
  const body = { requestKey: '', sourceVersion, name, kind, sha256: sha, bytes: file.size, mediaType: kind === 'MODEL' ? file.name.toLowerCase().endsWith('.glb') ? 'model/gltf-binary' as const : 'model/gltf+json' as const : 'application/octet-stream' as const, sourceReference: source, provenance, license, sourceFileId: kind === 'MODEL' ? sourceFile || undefined : undefined, parentVersionId: kind === 'ENGINE_VARIANT' ? model?.id : undefined, engine: kind === 'ENGINE_VARIANT' ? engine : undefined, engineBuild: kind === 'ENGINE_VARIANT' ? engineBuild : undefined }
  body.requestKey = await sha256(new TextEncoder().encode(JSON.stringify(body)).buffer)
  const reserved = await api.reserveSimulationAsset(body)
  if (reserved.state === 'PENDING' || reserved.state === 'STAGED' || reserved.state === 'STORED') await api.uploadSimulationAsset(reserved.id, bytes)
  if (!signal.aborted) await navigate({ search: (old) => ({ ...old, upload: reserved.id }) })
 })
 if (checkAuthorAccess && auth.isLoading) return <p className="p-4" role="status">Checking explicit simulation authoring access…</p>
 if (!checkAuthorAccess || auth.isError || !allowed) return (
  <div className="ux-page assets-workspace space-y-6 p-4">
   <div className="space-y-3">
    <h1 className="text-xl font-semibold">Asset library</h1>
    <p role="alert">This view requires an explicit EXERCISE_INPUT author grant for the selected workspace and environment. Exercise COP access alone does not grant authoring access.</p>
    <div className="flex flex-wrap gap-4">
     <Link className="underline" to="/scenarios">Exercise scenarios</Link>
     <Link className="underline" to="/map">Operational map</Link>
    </div>
   </div>
   {canOperationalRead && (
    <section aria-label="Read-only runtime simulation 3D catalog" className="space-y-3 border-t border-edge pt-4">
     <p className="ux-status">Read-only runtime catalog (operational.read · EXERCISE_INPUT authoring remains locked)</p>
     <RuntimeSimAssetCatalog />
    </section>
   )}
  </div>
 )
 return <div className="ux-page assets-workspace space-y-4" aria-label="Simulation asset registry">
  {!host&&<header className="ux-page-heading"><div><p className="ux-kicker">Simulation · Protected authoring</p><h1>Asset library</h1><p>Validated visual geometry, reusable actor templates and versioned georeferenced environments.</p></div><div className="ux-actions"><button className="ux-button" onClick={()=>{setView('imports');setAdmitOpen(true)}}>Import an asset</button><Link className="ux-button" to="/simulation-studio">Open Studio →</Link></div></header>}
  <div className="ux-tabs" role="group" aria-label="Asset library sections">{[['models','Visual models'],['catalog','Runtime 3D catalog'],['definitions','Templates & environments'],['imports','Imports & validation']].map(([id,label])=><button key={id} aria-pressed={view===id} onClick={()=>setView(id as typeof view)}>{label}</button>)}{host&&<button className="ml-auto" onClick={()=>{setView('imports');setAdmitOpen(true)}}>Import an asset</button>}</div>
  {view==='catalog'&&<RuntimeSimAssetCatalog />}
  {view==='models'&&<section aria-label="Visual model library" className="space-y-4"><div className="library-toolbar"><div><h2 className="text-lg font-semibold">Visual model library</h2><p className="ux-muted">{models.data?.items.length??'—'} validated models · select a model for dimensions, rights and templates</p></div><label>Find a model<input type="search" className={field} value={modelSearch} onChange={e=>setModelSearch(e.target.value)} placeholder="Search aircraft, terrain, vehicle…" /></label></div>{models.isPending&&<p role="status">Loading validated models…</p>}<div className="model-gallery">{models.data?.items.filter(m=>m.upload.name.toLowerCase().includes(modelSearch.toLowerCase())).map(m=><article className="model-card" key={m.id}><button className="model-preview-button" aria-label={'Inspect model '+m.upload.name} aria-pressed={search.model===m.id} onClick={()=>{setAdmitOpen(false);void navigate({search:old=>({...old,model:m.id})})}}><Suspense fallback={<p role="status">Loading model preview…</p>}><ModelThumbnail model={m} load={loadModel}/></Suspense><span className="model-card-name">{m.upload.name}<span aria-hidden="true">↗</span></span></button><div className="model-card-meta"><p>{m.validation.bounds.max.map((v,i)=>(v-m.validation.bounds.min[i]).toFixed(1)).join(' × ')} m</p><span>{m.validation.triangles.toLocaleString()} triangles</span><p className="model-license" title={m.upload.license.attribution+' · '+m.upload.license.licenseId}>{m.upload.license.licenseId}</p></div></article>)}</div>{models.isSuccess&&!models.data.items.some(m=>m.upload.name.toLowerCase().includes(modelSearch.toLowerCase()))&&<div className="workspace-empty"><h3>No models match this search</h3><button className="ux-button" onClick={()=>setModelSearch('')}>Clear model search</button></div>}</section>}
  {view==='imports'&&<p>Initial profile: static glTF 2.0/GLB, embedded resources only, at most 16 MiB. External references, archives, compressed extensions, skins and animation are rejected. Units and scene bounds are validated by the import worker. Visual detail does not certify physics or sensor fidelity.</p>}
  {(error || uploads.isError || models.isError || selected.isError || templates.isError || environments.isError || attempts.isError) && <p role="alert">{error || 'Some protected authoring records are unavailable. Check your access, selection and connection.'}</p>}
  {view==='imports'&&<details open={admitOpen} onToggle={(e) => setAdmitOpen(e.currentTarget.open)} className="rounded border border-edge p-3"><summary className="min-h-10 cursor-pointer font-semibold">Admit an asset</summary><section className="space-y-3" aria-label="Admit simulation asset"><p className="ux-muted">Retain reviewed source bytes and send portable geometry for validation. Required rights and provenance remain attached to the asset.</p>
   <div className="rounded border border-edge bg-panel/60 p-3 space-y-2"><label className="block text-sm font-medium">Pre-fill from normalized pipeline bundle (optional <code>bundle.json</code>)<input className={field} type="file" accept=".json,application/json" onChange={(e) => void loadStagedBundle(e.target.files?.[0] ?? null)} /></label>{stagedBundle && <p className="text-xs ux-muted">Loaded <strong>{stagedBundle.profileId}</strong> · {stagedBundle.triangles.toLocaleString()} tris · {(stagedBundle.bytes / 1024).toFixed(1)} KiB · {stagedBundle.boundsM} · stripped extensions: {stagedBundle.removedExtensions.length ? stagedBundle.removedExtensions.join(', ') : 'none'} · expected SHA-256 <code>{stagedBundle.expectedSha256.slice(0, 12)}…</code>. Attach the matching <code>model.glb</code> and confirm rights below.</p>}</div>
   <div className="grid grid-cols-1 gap-3 md:grid-cols-2"><label>Asset name<input className={field} value={name} maxLength={200} onChange={(e) => setName(e.target.value)} /></label><label>Artifact purpose<select className={field} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}><option value="MODEL">Portable visual model</option><option value="SOURCE">Authoring source (retained, never executed)</option><option value="ENGINE_VARIANT">Separate engine variant (opaque)</option></select></label><label>Source / import revision<input className={field} value={sourceVersion} maxLength={128} onChange={(e) => setSourceVersion(e.target.value)} /></label><label>Asset file<input className={field} type="file" accept={kind === 'MODEL' ? '.glb,.gltf' : undefined} onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label><label>Original source reference (HTTPS)<input className={field} value={source} onChange={(e) => setSource(e.target.value)} /></label></div>
   <label>Source and processing provenance<textarea className={field} maxLength={2000} value={provenance} onChange={(e) => setProvenance(e.target.value)} /></label>
   {kind === 'MODEL' && <label>Retained authoring source (optional; must preserve the same license)<select className={field} value={sourceFile} onChange={(e) => setSourceFile(e.target.value)}><option value="">Source reference only</option>{uploads.data?.items.filter((u) => u.kind === 'SOURCE' && u.state === 'STORED').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></label>}
   {kind === 'ENGINE_VARIANT' ? <><p>Variants pin the selected validated model and inherit its license. Storage does not assert engine compatibility or select an EMAD engine.</p><div className="grid grid-cols-1 gap-3 md:grid-cols-2"><label>Variant engine<input className={field} value={engine} onChange={(e) => setEngine(e.target.value)} /></label><label>Engine build/version<input className={field} value={engineBuild} onChange={(e) => setEngineBuild(e.target.value)} /></label></div></> : <><div className="grid grid-cols-1 gap-3 md:grid-cols-2"><label>Reviewed license record / identifier<input className={field} value={licenseID} onChange={(e) => setLicenseID(e.target.value)} /></label><label>License terms URL<input className={field} value={terms} onChange={(e) => setTerms(e.target.value)} /></label><label>Required attribution<input className={field} value={attribution} onChange={(e) => setAttribution(e.target.value)} /></label><label>Legal basis and usage limitations<textarea className={field} value={basis} onChange={(e) => setBasis(e.target.value)} /></label></div><label className="flex min-h-10 items-center gap-2"><input type="checkbox" checked={redistribute} onChange={(e) => setRedistribute(e.target.checked)} />Reviewed terms also permit redistribution</label></>}
   <label className="flex min-h-10 items-center gap-2"><input type="checkbox" checked={rights} onChange={(e) => setRights(e.target.checked)} />I reviewed the terms and confirm perpetual source retention and internal simulation use.</label>
   <button className={button} disabled={busy || !file || !rights || kind === 'ENGINE_VARIANT' && !model} onClick={() => void upload()}>Retain and queue asset</button>
  </section></details>}
  {view==='imports'&&<section className="space-y-2" aria-label="Import history"><h2 className="text-lg font-semibold">Import history</h2><p>STAGED assets wait for the asset validation worker. Rejected sources retain diagnostics and exact bytes. Storage failures can be retried with the same metadata and file.</p>{uploads.data?.truncated && <p>Showing at most 100 artifacts.</p>}{uploads.data?.total === 0 && <p>No retained model artifacts in this environment.</p>}
   {uploads.data?.items.map((u) => <article className="min-w-0 space-y-1 rounded border border-edge p-3" key={u.id}><strong>{u.name} · revision {u.sourceVersion} · {u.kind} · {u.state}</strong><details><summary>Retained bytes & import identity</summary><p className="break-all">SHA-256 {u.sha256} · {u.bytes} bytes · attempt {u.attempts}</p></details><p>{u.errorCode || (u.kind === 'MODEL' ? 'Bounded import validation' : 'Opaque retained artifact; not executed or validated as geometry')}</p><div className="flex flex-wrap gap-2"><button className={button} onClick={() => void navigate({ search: (old) => ({ ...old, upload: u.id }) })}>Inspect import attempts for {u.name}</button>{u.state !== 'PENDING' && <button className={button} onClick={() => void download(() => api.downloadSimulationAsset(u.id), `${u.id}.bin`)}>Download source for {u.name}</button>}</div></article>)}
   {attempts.data && <details><summary>Selected import attempts and build provenance</summary><pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(attempts.data.items, null, 2)}</pre></details>}
  </section>}
  {model&&view==='models'&&<SideSheet title={model.upload.name} onClose={()=>void navigate({search:old=>({...old,model:undefined})})}><section className="space-y-2" aria-label="Validated visual models"><h2 className="text-lg font-semibold">Validated visual models</h2>{models.data?.total === 0 && <p>No model versions have passed validation yet.</p>}{models.data?.truncated && <p>Showing at most 100 model versions.</p>}
   {model && <article className="min-w-0 space-y-3 rounded border border-edge p-3" aria-label="Selected visual model"><h3 className="font-semibold">{model.upload.name} · visual only</h3><p>{model.validation.vertices} rendered vertices · {model.validation.triangles} {model.validation.triangles === 1 ? 'triangle' : 'triangles'} · {model.validation.nodes} nodes · {model.validation.textureCount} textures</p><p>Units: {model.validation.units} · axes: right-handed, Y up, +Z forward</p><p>Scene bounds (metres): min {model.validation.bounds.min.join(', ')}; max {model.validation.bounds.max.join(', ')}.</p><p>{model.upload.license.attribution} · license {model.upload.license.licenseId} · redistribution {model.upload.license.allowRedistribution ? 'permitted by declared terms' : 'not permitted by this record'}</p><p>{model.upload.license.legalBasis}</p><p>{model.upload.provenance}</p><p>{model.validation.importer} · Khronos validator {model.validation.validatorVersion}</p><button className={button} onClick={() => void download(() => api.getSimulationModelManifest(model.id), `${model.id}.validation.json`)}>Download exact validation manifest</button><details><summary>Materials, source hashes and build provenance</summary><pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(model, null, 2)}</pre></details>
    <details><summary className="min-h-11 cursor-pointer font-semibold">Create an actor template from this model</summary><section className="space-y-2" aria-label="Actor template authoring"><h3 className="font-semibold">Register an actor template</h3><p>A reusable behavior declaration. This does not instantiate a runtime actor or validate physical performance.</p><label>Template name<input className={field} value={templateName} onChange={(e) => setTemplateName(e.target.value)} /></label><label>Declared behavior<select className={field} value={behavior} onChange={(e) => { setBehavior(e.target.value as typeof behavior); setSpeed('0') }}><option value="STATIC">Static</option><option value="WAYPOINT_KINEMATIC">Abstract waypoint kinematics</option></select></label>{behavior !== 'STATIC' && <label>Declared maximum speed (m/s)<input className={field} type="number" min={0} max={400} value={speed} onChange={(e) => setSpeed(e.target.value)} /></label>}<label>Behavior limitations<textarea className={field} maxLength={2000} value={limits} onChange={(e) => setLimits(e.target.value)} /></label><button className={button} disabled={busy} onClick={() => void act(() => api.createSimulationTemplate({ name: templateName, modelVersionId: model.id, behavior, maxSpeedMps: behavior === 'STATIC' ? 0 : Number(speed), fidelity: 'abstract_behavior', limitations: limits }))}>Record actor template</button></section></details>
    <details><summary className="min-h-11 cursor-pointer font-semibold">Register this model as a visual environment</summary><section className="space-y-2" aria-label="Environment asset authoring"><h3 className="font-semibold">Register a visual environment</h3><p>Bind this visual geometry to a declared S0 local frame. glTF X maps east, Y up and Z south. This record does not assert surveyed terrain or load a scene.</p><label>Environment asset name<input className={field} value={envName} onChange={(e) => setEnvName(e.target.value)} /></label><div className="grid grid-cols-1 gap-3 sm:grid-cols-3"><label>Origin longitude<input className={field} type="number" step="any" value={lng} onChange={(e) => setLng(e.target.value)} /></label><label>Origin latitude<input className={field} type="number" step="any" value={lat} onChange={(e) => setLat(e.target.value)} /></label><label>Ellipsoidal height (metres)<input className={field} type="number" step="any" value={height} onChange={(e) => setHeight(e.target.value)} /></label></div><label>Environment source and placement provenance<textarea className={field} value={envProvenance} onChange={(e) => setEnvProvenance(e.target.value)} /></label><button className={button} disabled={busy || lng === '' || lat === '' || height === ''} onClick={() => void act(() => api.createSimulationEnvironment({ name: envName, modelVersionId: model.id, fidelity: 'visual_only', provenance: envProvenance, modelAxesToEnu: 'x_east_y_up_z_south', frame: { crs: 'EPSG:4326', order: 'longitude_latitude', axes: 'east_north_up', units: 'metres', orientation: 'heading_clockwise_from_north_pitch_nose_up_roll_right_degrees', transform: 'wgs84-ecef-enu-v1', origin: { longitude: Number(lng), latitude: Number(lat), height: Number(height), verticalDatum: 'WGS84_ELLIPSOID' } } }))}>Record environment asset</button></section></details>
   </article>}
  </section></SideSheet>}
  {view==='definitions'&&<section aria-label="Authored templates and environments" className="space-y-4"><header><h2 className="text-lg font-semibold">Actor templates</h2><p className="ux-muted">Reusable behavior definitions · {templates.data?.items.length??'—'} retained versions. Edits create new records.</p></header><div className="definition-grid">{templates.data?.items.map(t=><article className="definition-card" key={t.id}><span className="ux-status">{t.behavior==='STATIC'?'Stationary':'Waypoint movement'}</span><h3>{t.name}</h3><dl><div><dt>Maximum declared speed</dt><dd>{t.maxSpeedMps} m/s</dd></div><div><dt>Fidelity</dt><dd>{t.fidelity.replaceAll('_',' ')}</dd></div></dl><details><summary>Behavior & limitations</summary><p>{t.limitations}</p><p>Behavior contract: {t.behavior}</p></details><button className="ux-button" onClick={()=>{setView('models');void navigate({search:old=>({...old,model:t.modelVersionId})})}}>Inspect underlying model</button></article>)}</div>{templates.data?.items.length===0&&<p className="ux-notice">No actor templates yet. Inspect a validated model to create its behavior definition.</p>}<header><h2 className="text-lg font-semibold">Georeferenced environments</h2><p className="ux-muted">Retained visual context with an explicit local origin and datum.</p></header><div className="definition-grid">{environments.data?.items.map(e=><article className="definition-card" key={e.id}><span className="ux-status">{e.fidelity.replaceAll('_',' ')}</span><h3>{e.name}</h3><dl><div><dt>Origin · longitude / latitude</dt><dd>{e.frame.origin.longitude}, {e.frame.origin.latitude}</dd></div><div><dt>Origin height</dt><dd>{e.frame.origin.height.toFixed(2)} m · WGS84 ellipsoid</dd></div></dl><details><summary>Exact origin & coordinate frame</summary><p>Longitude {e.frame.origin.longitude} · latitude {e.frame.origin.latitude} · height {e.frame.origin.height} m WGS84 ellipsoid.</p><p>Visual geometry does not certify physical or sensor fidelity.</p></details><Link className="ux-button" to="/simulation-studio">Use an environment in Studio →</Link></article>)}</div>{environments.data?.items.length===0&&<p className="ux-notice">No registered environments. Inspect a retained visual model to register an explicit geographic origin.</p>}</section>}
 </div>
}
