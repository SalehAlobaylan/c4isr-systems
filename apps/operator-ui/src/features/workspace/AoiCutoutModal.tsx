import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Feature } from 'geojson'
import {
  ACESFilmicToneMapping,
  AmbientLight,
  Box3,
  Color,
  DirectionalLight,
  DoubleSide,
  Float32BufferAttribute,
  GridHelper,
  Group,
  Line,
  LineBasicMaterial,
  Mesh,
  MeshStandardMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  SphereGeometry,
  Vector3,
  WebGLRenderer,
  BufferGeometry,
} from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { buildBatchedSceneBuildings, type BuildingColorMode } from './BuildingRenderer'
import type { SceneFeature } from './GeographicSceneLayers'

const EMPTY_FEATURES: Feature[] = []
const EMPTY_BUILDINGS: SceneFeature[] = []

interface AoiCutoutModalProps {
  open: boolean
  title: string
  bounds: [number, number, number, number]
  features?: Feature[]
  buildingFeatures?: SceneFeature[]
  onClose: () => void
}

function projectLonLatToLocal(
  lon: number,
  lat: number,
  originLon: number,
  originLat: number,
  scaleX = 1,
  scaleZ = 1,
): [number, number] {
  const cosLat = Math.max(0.2, Math.cos((originLat * Math.PI) / 180))
  const east = (lon - originLon) * 111319.49 * cosLat * scaleX
  const north = (lat - originLat) * 111132.92 * scaleZ
  return [east, -north]
}

export function AoiCutoutModal({
  open,
  title,
  bounds,
  features = EMPTY_FEATURES,
  buildingFeatures = EMPTY_BUILDINGS,
  onClose,
}: AoiCutoutModalProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [viewMode, setViewMode] = useState<'site' | 'plan'>('site')
  const [colorMode, setColorMode] = useState<BuildingColorMode>(0)
  const [webglError, setWebglError] = useState<string | null>(null)
  const controlsRef = useRef<{
    setView: (mode: 'site' | 'plan') => void
    setColorMode: (mode: BuildingColorMode) => void
  } | null>(null)
  const [wBound, sBound, eBound, nBound] = bounds

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  useEffect(() => {
    if (!open || !hostRef.current) return
    const container = hostRef.current
    setWebglError(null)

    let renderer: WebGLRenderer
    try {
      renderer = new WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
    } catch (err) {
      setWebglError(err instanceof Error ? err.message : 'WebGL unavailable for 3D AOI cutout')
      return
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5))
    renderer.setSize(container.clientWidth || 800, container.clientHeight || 520)
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = PCFShadowMap
    renderer.toneMapping = ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.08
    container.innerHTML = ''
    container.appendChild(renderer.domElement)

    const scene = new Scene()
    scene.background = new Color(0x09111b)

    const west = wBound
    const south = sBound
    const east = eBound
    const north = nBound
    const originLon = (west + east) * 0.5
    const originLat = (south + north) * 0.5
    const cosLat = Math.max(0.2, Math.cos((originLat * Math.PI) / 180))
    const rawSpanX = Math.max(200, (east - west) * 111319.49 * cosLat)
    const rawSpanZ = Math.max(200, (north - south) * 111132.92)
    const spanX = Math.min(45000, rawSpanX)
    const spanZ = Math.min(45000, rawSpanZ)
    const scaleX = spanX / rawSpanX
    const scaleZ = spanZ / rawSpanZ
    const span = Math.max(spanX, spanZ)

    const camera = new PerspectiveCamera(
      42,
      (container.clientWidth || 800) / Math.max(1, container.clientHeight || 520),
      Math.max(1, span * 0.002),
      span * 14,
    )
    camera.position.set(span * 0.72, span * 0.58, span * 0.78)

    const orbit = new OrbitControls(camera, renderer.domElement)
    orbit.enableDamping = true
    orbit.dampingFactor = 0.08
    orbit.maxPolarAngle = Math.PI * 0.48
    orbit.target.set(0, span * 0.02, 0)
    orbit.update()

    const ambient = new AmbientLight(0x88a5c4, 0.85)
    scene.add(ambient)
    const sun = new DirectionalLight(0xfff1dc, 1.45)
    sun.position.set(span * 0.55, span * 0.9, span * 0.45)
    sun.castShadow = true
    sun.shadow.mapSize.set(1024, 1024)
    sun.shadow.camera.left = -span * 0.65
    sun.shadow.camera.right = span * 0.65
    sun.shadow.camera.top = span * 0.65
    sun.shadow.camera.bottom = -span * 0.65
    sun.shadow.camera.near = span * 0.05
    sun.shadow.camera.far = span * 3
    scene.add(sun)

    const blockGroup = new Group()
    scene.add(blockGroup)

    // Cutout relief block with vertical geological side skirts
    const segs = 40
    const surfGeom = new PlaneGeometry(spanX, spanZ, segs, segs)
    surfGeom.rotateX(-Math.PI / 2)
    const pos = surfGeom.attributes.position
    let minY = Infinity
    const reliefAmp = Math.min(180, span * 0.032)
    for (let i = 0; i < pos.count; i++) {
      const vx = pos.getX(i)
      const vz = pos.getZ(i)
      const nx = vx / (spanX * 0.5)
      const nz = vz / (spanZ * 0.5)
      const h =
        Math.sin(nx * 2.2 + 0.5) * Math.cos(nz * 2.1 - 0.3) * reliefAmp * 0.6 +
        Math.cos((nx + nz) * 3.1) * reliefAmp * 0.4
      pos.setY(i, h)
      if (h < minY) minY = h
    }
    surfGeom.computeVertexNormals()
    const baseSkirtY = minY - Math.max(12, span * 0.045)

    const surfMesh = new Mesh(
      surfGeom,
      new MeshStandardMaterial({ color: 0x203244, roughness: 0.86, metalness: 0.08 }),
    )
    surfMesh.receiveShadow = true
    blockGroup.add(surfMesh)

    // Extract boundary vertices along the 4 edges of the displaced grid to build flush geological skirts
    const rowStride = segs + 1
    const skirtVerts: number[] = []
    const pushQuad = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
      skirtVerts.push(ax, ay, az, bx, by, bz, bx, baseSkirtY, bz)
      skirtVerts.push(ax, ay, az, bx, baseSkirtY, bz, ax, baseSkirtY, az)
    }
    for (let c = 0; c < segs; c++) {
      const topA = c
      const topB = c + 1
      pushQuad(pos.getX(topA), pos.getY(topA), pos.getZ(topA), pos.getX(topB), pos.getY(topB), pos.getZ(topB))
      const botA = segs * rowStride + c
      const botB = segs * rowStride + c + 1
      pushQuad(pos.getX(botB), pos.getY(botB), pos.getZ(botB), pos.getX(botA), pos.getY(botA), pos.getZ(botA))
    }
    for (let r = 0; r < segs; r++) {
      const leftA = r * rowStride
      const leftB = (r + 1) * rowStride
      pushQuad(pos.getX(leftB), pos.getY(leftB), pos.getZ(leftB), pos.getX(leftA), pos.getY(leftA), pos.getZ(leftA))
      const rightA = r * rowStride + segs
      const rightB = (r + 1) * rowStride + segs
      pushQuad(pos.getX(rightA), pos.getY(rightA), pos.getZ(rightA), pos.getX(rightB), pos.getY(rightB), pos.getZ(rightB))
    }
    const skirtGeom = new BufferGeometry()
    skirtGeom.setAttribute('position', new Float32BufferAttribute(skirtVerts, 3))
    skirtGeom.computeVertexNormals()
    const skirtMesh = new Mesh(
      skirtGeom,
      new MeshStandardMaterial({ color: 0x0f1924, roughness: 0.94, metalness: 0.04, side: DoubleSide }),
    )
    blockGroup.add(skirtMesh)

    const baseGrid = new GridHelper(span * 1.4, 24, 0x264460, 0x152536)
    baseGrid.position.y = baseSkirtY - 1
    blockGroup.add(baseGrid)

    // Render AOI vector features scaled proportionally onto the relief cutout block
    const featureDisposables: Array<{ dispose: () => void }> = []
    const addRingLine = (ring: number[][]) => {
      if (ring.length < 2) return
      const pts = ring.map(([lon, lat]) => {
        const [ex, ez] = projectLonLatToLocal(lon, lat, originLon, originLat, scaleX, scaleZ)
        return new Vector3(ex, reliefAmp + 4, ez)
      })
      const lg = new BufferGeometry().setFromPoints(pts)
      const lm = new LineBasicMaterial({ color: 0x38bdf8 })
      blockGroup.add(new Line(lg, lm))
      featureDisposables.push(lg, lm)
    }

    for (const f of features.slice(0, 64)) {
      if (f.geometry.type === 'Point') {
        const [lon, lat] = f.geometry.coordinates
        const [ex, ez] = projectLonLatToLocal(lon, lat, originLon, originLat, scaleX, scaleZ)
        const pinGeom = new SphereGeometry(Math.max(4, span * 0.012), 12, 10)
        const pinMat = new MeshStandardMaterial({ color: 0xffb347, emissive: 0xb45309, emissiveIntensity: 0.65 })
        const pin = new Mesh(pinGeom, pinMat)
        pin.position.set(ex, Math.max(10, span * 0.03), ez)
        pin.castShadow = true
        blockGroup.add(pin)
        featureDisposables.push(pinGeom, pinMat)
      } else if (f.geometry.type === 'Polygon') {
        addRingLine(f.geometry.coordinates[0] ?? [])
      } else if (f.geometry.type === 'MultiPolygon') {
        for (const poly of f.geometry.coordinates.slice(0, 12)) {
          addRingLine(poly[0] ?? [])
        }
      } else if (f.geometry.type === 'LineString') {
        addRingLine(f.geometry.coordinates)
      }
    }

    let buildingsHandle: ReturnType<typeof buildBatchedSceneBuildings> | null = null
    if (buildingFeatures.length > 0) {
      buildingsHandle = buildBatchedSceneBuildings(buildingFeatures, { opacity: 0.9, colorMode })
      const box = new Box3().setFromObject(buildingsHandle.object)
      if (!box.isEmpty()) {
        const center = box.getCenter(new Vector3())
        buildingsHandle.object.position.set(-center.x, -box.min.y + 1, -center.z)
      }
      blockGroup.add(buildingsHandle.object)
    }

    controlsRef.current = {
      setView(mode) {
        if (mode === 'plan') {
          camera.position.set(0, span * 1.25, 0.01)
          orbit.target.set(0, 0, 0)
        } else {
          camera.position.set(span * 0.72, span * 0.58, span * 0.78)
          orbit.target.set(0, span * 0.02, 0)
        }
        orbit.update()
      },
      setColorMode(m) {
        buildingsHandle?.setColorMode(m)
      },
    }

    const resizeObserver = new ResizeObserver(() => {
      const w = container.clientWidth || 800
      const h = Math.max(1, container.clientHeight || 520)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      renderer.setSize(w, h)
    })
    resizeObserver.observe(container)

    let rafId = 0
    const tick = () => {
      orbit.update()
      renderer.render(scene, camera)
      rafId = requestAnimationFrame(tick)
    }
    rafId = requestAnimationFrame(tick)

    return () => {
      cancelAnimationFrame(rafId)
      resizeObserver.disconnect()
      controlsRef.current = null
      orbit.dispose()
      surfGeom.dispose()
      ;(surfMesh.material as MeshStandardMaterial).dispose()
      skirtGeom.dispose()
      ;(skirtMesh.material as MeshStandardMaterial).dispose()
      baseGrid.geometry.dispose()
      ;(baseGrid.material as LineBasicMaterial).dispose()
      for (const d of featureDisposables) d.dispose()
      buildingsHandle?.dispose()
      sun.shadow.map?.dispose()
      sun.dispose()
      ambient.dispose()
      scene.clear()
      renderer.dispose()
      renderer.domElement.remove()
    }
  }, [open, wBound, sBound, eBound, nBound, features, buildingFeatures])

  useEffect(() => {
    controlsRef.current?.setView(viewMode)
  }, [viewMode])

  useEffect(() => {
    controlsRef.current?.setColorMode(colorMode)
  }, [colorMode])

  if (!open) return null

  const modal = (
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="3D AOI Cutout"
    >
      <div className="flex h-[min(86vh,720px)] w-[min(92vw,1040px)] flex-col overflow-hidden rounded-md border border-[var(--emad-border-control)] bg-[var(--emad-surface-panel)] shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--emad-border-subtle)] px-4 py-2.5">
          <div>
            <h2 className="text-sm font-semibold">3D AOI Cutout — {title}</h2>
            <p className="font-mono text-xs text-[var(--emad-text-secondary)]">
              [{bounds.map((v) => v.toFixed(4)).join(', ')}] · Display block only
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="ux-button text-xs"
              data-primary={viewMode === 'site' ? 'true' : undefined}
              onClick={() => setViewMode('site')}
            >
              3D Site
            </button>
            <button
              type="button"
              className="ux-button text-xs"
              data-primary={viewMode === 'plan' ? 'true' : undefined}
              onClick={() => setViewMode('plan')}
            >
              Top Plan
            </button>
            {buildingFeatures.length > 0 && (
              <select
                aria-label="Building shading mode"
                className="atlas-field mt-0 w-auto text-xs"
                value={colorMode}
                onChange={(e) => setColorMode(Number(e.target.value) as BuildingColorMode)}
              >
                <option value={0}>Architectural Dusk</option>
                <option value={1}>Height Gradient</option>
                <option value={2}>Height Provenance</option>
              </select>
            )}
            <button type="button" className="ux-button text-xs" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
        <div className="relative flex-1 bg-[#09111b]">
          {webglError ? (
            <div className="flex h-full items-center justify-center p-6 text-center text-sm text-[var(--emad-text-on-dark)]">
              3D AOI Cutout unavailable in this session: {webglError}
            </div>
          ) : (
            <div ref={hostRef} className="h-full w-full" />
          )}
        </div>
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal
}
