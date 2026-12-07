import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import * as T from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import {
  fetchSimAssetCatalog,
  fetchSimAssetGlb,
  type SimAssetCatalogEntry,
} from '@/features/workspace/map-panels/simPlatformGateway'

type AssetCategory = 'all' | 'airborne' | 'defense' | 'civilian' | 'props'

const AIRBORNE_ROLES = new Set([
  'ballistic_missile',
  'cruise_missile',
  'one_way_uav',
  'decoy',
  'interceptor',
])
const DEFENSE_ROLES = new Set([
  'tier1_sam',
  'tier2_shorad',
  'tier3_point_defense',
  'radar',
  'eo_ir',
  'acoustic',
])
const CIVILIAN_ROLES = new Set(['civilian_airliner', 'commercial_vessel'])

function categoryForRole(role: string): Exclude<AssetCategory, 'all'> {
  if (AIRBORNE_ROLES.has(role)) return 'airborne'
  if (DEFENSE_ROLES.has(role)) return 'defense'
  if (CIVILIAN_ROLES.has(role)) return 'civilian'
  return 'props'
}

// Serialize WebGL thumbnail rendering on one shared offscreen renderer and cache data URLs
// so all 17 catalog cards and category filter switches render instantaneously without context loss.
let thumbQueue = Promise.resolve()
let sharedThumbRenderer: T.WebGLRenderer | null = null
const thumbCache = new Map<string, string>()

function getSharedThumbRenderer(): T.WebGLRenderer {
  if (sharedThumbRenderer) return sharedThumbRenderer
  const renderer = new T.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
  renderer.setSize(300, 200)
  renderer.setClearColor(0x16222c)
  renderer.toneMapping = T.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.1
  sharedThumbRenderer = renderer
  return renderer
}

function RuntimeGlbThumbnail({ entry }: { entry: SimAssetCatalogEntry }) {
  const cacheKey = `${entry.role}:${entry.sha256}`
  const [src, setSrc] = useState(() => thumbCache.get(cacheKey) ?? '')
  const [error, setError] = useState('')

  useEffect(() => {
    const cached = thumbCache.get(cacheKey)
    if (cached) {
      setSrc(cached)
      setError('')
      return
    }
    let cancelled = false
    setSrc('')
    setError('')

    const renderThumb = async () => {
      if (cancelled) return
      const hot = thumbCache.get(cacheKey)
      if (hot) {
        if (!cancelled) setSrc(hot)
        return
      }
      let scene: T.Scene | undefined
      try {
        const blob = await fetchSimAssetGlb(entry.role)
        const bytes = await blob.arrayBuffer()
        if (cancelled) return

        const actualSha = [
          ...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        ]
          .map((v) => v.toString(16).padStart(2, '0'))
          .join('')
        if (actualSha !== entry.sha256.toLowerCase()) {
          throw new Error(`SHA-256 mismatch for ${entry.role}`)
        }

        const manager = new T.LoadingManager()
        manager.setURLModifier((url) => {
          if (!url.startsWith('data:') && !url.startsWith('blob:')) {
            throw new Error('External resource denied')
          }
          return url
        })

        const gltf = await new GLTFLoader(manager).parseAsync(bytes, '')
        if (cancelled) return

        scene = new T.Scene()
        scene.add(gltf.scene)

        const box = new T.Box3().setFromObject(gltf.scene)
        const center = box.getCenter(new T.Vector3())
        const size = Math.max(0.1, box.getSize(new T.Vector3()).length())

        const camera = new T.PerspectiveCamera(40, 1.5, size / 1000, size * 10)
        camera.position.copy(center).add(new T.Vector3(size * 0.72, size * 0.56, size * 0.84))
        camera.lookAt(center)

        scene.add(new T.HemisphereLight(0xdbeafe, 0x3b352a, 2.4))
        const keyLight = new T.DirectionalLight(0xfff4df, 2.1)
        keyLight.position.set(size * 2, size * 3, size * 2)
        scene.add(keyLight)

        const renderer = getSharedThumbRenderer()
        renderer.render(scene, camera)
        const dataUrl = renderer.domElement.toDataURL('image/png')
        thumbCache.set(cacheKey, dataUrl)

        if (!cancelled) {
          setSrc(dataUrl)
        }
      } catch {
        if (!cancelled) {
          setError('Preview unavailable; integrity and dimensions remain available.')
        }
      } finally {
        scene?.traverse((o) => {
          const mesh = o as T.Mesh
          mesh.geometry?.dispose()
          const mats = mesh.material
            ? Array.isArray(mesh.material)
              ? mesh.material
              : [mesh.material]
            : []
          for (const m of mats) {
            for (const v of Object.values(m)) {
              if (v instanceof T.Texture) v.dispose()
            }
            m.dispose()
          }
        })
      }
    }

    thumbQueue = thumbQueue.then(renderThumb, renderThumb)
    return () => {
      cancelled = true
    }
  }, [cacheKey, entry.role, entry.sha256])

  if (src) {
    return (
      <img
        src={src}
        width={300}
        height={200}
        alt={`${entry.displayName} · TRELLIS PBR 3D thumbnail`}
        className="aspect-[3/2] w-full rounded bg-[#16222c] object-cover"
      />
    )
  }

  return (
    <p role="status" className="flex aspect-[3/2] items-center rounded bg-[#16222c] p-3 text-sm ux-muted">
      {error || 'Rendering validated GLB preview…'}
    </p>
  )
}

export function RuntimeSimAssetCatalog() {
  const [category, setCategory] = useState<AssetCategory>('all')
  const [searchText, setSearchText] = useState('')

  const simCatalog = useQuery({
    queryKey: ['emad', 'runtime-sim-asset-catalog'],
    queryFn: () => fetchSimAssetCatalog(),
    retry: false,
  })

  const allEntries = useMemo(
    () => (simCatalog.data ? Object.values(simCatalog.data.assets) : []),
    [simCatalog.data],
  )

  const filtered = useMemo(() => {
    const q = searchText.trim().toLowerCase()
    return allEntries.filter((e) => {
      if (category !== 'all' && categoryForRole(e.role) !== category) return false
      if (!q) return true
      return (
        e.displayName.toLowerCase().includes(q) ||
        e.role.toLowerCase().includes(q) ||
        e.file.toLowerCase().includes(q)
      )
    })
  }, [allEntries, category, searchText])

  const trellisCount = useMemo(
    () => allEntries.filter((a) => a.sourceOrigin.startsWith('trellis-local:')).length,
    [allEntries],
  )
  const accentedCount = useMemo(
    () => allEntries.filter((a) => (a.tintTargets?.length ?? 0) > 0).length,
    [allEntries],
  )

  return (
    <section aria-label="Active runtime 3D simulation catalog" className="space-y-4">
      <header className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-lg font-semibold">Active 3D simulation catalog</h2>
            <p className="ux-muted">
              {simCatalog.data
                ? `${allEntries.length} validated SHA-256 GLBs served to /sim-viewers/{sim,salvo,coverage}/ · ${trellisCount} generated locally via TRELLIS + TanStack AI · ${accentedCount} team-accented (visual-only)`
                : simCatalog.isPending
                  ? 'Loading runtime simulation catalog…'
                  : 'Simulation catalog endpoint unavailable.'}
            </p>
          </div>
          <div className="flex flex-wrap gap-2 text-xs">
            <a href="/sim-viewers/sim/" target="_blank" rel="noreferrer" className="ux-button">
              Sim 3D ↗
            </a>
            <a href="/sim-viewers/salvo/" target="_blank" rel="noreferrer" className="ux-button">
              Salvo 3D ↗
            </a>
            <a href="/sim-viewers/coverage/" target="_blank" rel="noreferrer" className="ux-button">
              Coverage 3D ↗
            </a>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {(
            [
              ['all', `All (${allEntries.length})`],
              ['airborne', 'Airborne'],
              ['defense', 'Defenses & Sensors'],
              ['civilian', 'Civilian'],
              ['props', 'Props'],
            ] as Array<[AssetCategory, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className="ux-button text-xs"
              aria-pressed={category === id}
              onClick={() => setCategory(id)}
            >
              {label}
            </button>
          ))}
          <input
            type="search"
            aria-label="Filter runtime 3D catalog"
            className="ml-auto min-h-9 rounded border border-edge bg-panel px-3 py-1 text-sm"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Filter role or asset…"
          />
        </div>
      </header>

      {simCatalog.isError && (
        <p role="alert" className="ux-notice">
          Could not load runtime 3D catalog from simulation gateway. Ensure the local simulation service is running.
        </p>
      )}

      {simCatalog.data && (
        <div className="definition-grid">
          {filtered.map((a) => (
            <article className="definition-card space-y-2" key={a.role}>
              <RuntimeGlbThumbnail entry={a} />
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="ux-status">
                  {a.sourceOrigin.startsWith('trellis-local:') ? 'TRELLIS PBR' : 'Procedural'} · {a.profile}
                </span>
                {(a.tintTargets?.length ?? 0) > 0 && (
                  <span className="ux-status">{a.tintTargets!.join(', ')}</span>
                )}
              </div>
              <h3>{a.displayName}</h3>
              <dl>
                <div>
                  <dt>Role / File</dt>
                  <dd>
                    <code>{a.role}</code> · <code>{a.file}</code>
                  </dd>
                </div>
                <div>
                  <dt>Geometry &amp; Size</dt>
                  <dd>
                    {a.triangles.toLocaleString()} tris · {(a.bytes / 1024).toFixed(1)} KiB · {a.textureCount} tex
                  </dd>
                </div>
                <div>
                  <dt>Metric Bounds</dt>
                  <dd>
                    {a.boundsM.widthX.toFixed(2)} × {a.boundsM.heightY.toFixed(2)} × {a.boundsM.lengthZ.toFixed(2)} m ({a.pivot})
                  </dd>
                </div>
                <div>
                  <dt>License &amp; Integrity</dt>
                  <dd>
                    {a.licenseId} · <code>{a.sha256.slice(0, 12)}…</code>
                  </dd>
                </div>
              </dl>
            </article>
          ))}
        </div>
      )}
    </section>
  )
}
