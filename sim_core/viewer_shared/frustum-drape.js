import * as THREE from 'three';

const _scanGridCache = new Map();

function makeScanGridTexture(hexColor = 0xfbbf24) {
  if (typeof document === 'undefined') return null;
  if (_scanGridCache.has(hexColor)) return _scanGridCache.get(hexColor);
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const r = (hexColor >> 16) & 255;
  const g = (hexColor >> 8) & 255;
  const b = hexColor & 255;
  ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.16)`;
  ctx.fillRect(0, 0, 128, 128);
  ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, 0.55)`;
  ctx.lineWidth = 2;
  for (let i = 0; i <= 128; i += 32) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, 128);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, i);
    ctx.lineTo(128, i);
    ctx.stroke();
  }
  ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, 0.92)`;
  ctx.lineWidth = 4;
  ctx.strokeRect(2, 2, 124, 124);
  const tex = new THREE.CanvasTexture(canvas);
  tex.userData = { shared: true };
  tex.needsUpdate = true;
  _scanGridCache.set(hexColor, tex);
  return tex;
}

/**
 * Compute and render a 3D camera/EO-IR homography frustum projected onto target elevation.
 */
export function createSensorFrustum(sensor, opts = {}) {
  const enu = sensor.enu || [0, 0, 0];
  const mastH = Number(sensor.mastHeightM || sensor.mountHeightM || 28);
  const groundY = Number(enu[2] || 0);
  const apex = new THREE.Vector3(Number(enu[0] || 0), groundY + mastH, -Number(enu[1] || 0));

  const bearingDeg = Number(
    sensor.bearingDeg ?? sensor.azimuthDeg ?? sensor.headingDeg ?? sensor.lookAzimuthDeg ?? 45,
  );
  const pitchDownDeg = Math.max(4, Math.min(78, Number(sensor.pitchDownDeg ?? sensor.tiltDeg ?? 20)));
  const hFovDeg = Math.max(12, Math.min(120, Number(sensor.hFovDeg ?? sensor.fovDeg ?? 48)));
  const vFovDeg = Math.max(8, Math.min(80, Number(sensor.vFovDeg ?? 28)));
  const maxDist = Math.max(
    180,
    Math.min(Number(opts.maxDistance || sensor.maxRangeM || sensor.rangeM || 4200), 6500),
  );

  const color = opts.color ?? (sensor.type === 'eo_ir' ? 0xfbbf24 : sensor.type === 'acoustic' ? 0xc084fc : 0x38bdf8);
  const halfH = (hFovDeg * Math.PI) / 360;
  const halfV = (vFovDeg * Math.PI) / 360;
  const baseYaw = (bearingDeg * Math.PI) / 180;
  const basePitch = (pitchDownDeg * Math.PI) / 180;

  // Four frustum corner offsets: (dYaw, dPitch): TL, TR, BR, BL
  const cornersSpec = [
    [-halfH, -halfV],
    [halfH, -halfV],
    [halfH, halfV],
    [-halfH, halfV],
  ];

  const footprintPts = cornersSpec.map(([dy, dp]) => {
    const yaw = baseYaw + dy;
    const pitch = Math.max(0.05, Math.min(1.42, basePitch + dp));
    const cosP = Math.cos(pitch);
    const dx = Math.sin(yaw) * cosP;
    const dyUp = -Math.sin(pitch);
    const dz = -Math.cos(yaw) * cosP;
    const dropY = groundY + 0.8 - apex.y;
    const tGround = dyUp < -0.02 ? dropY / dyUp : maxDist;
    const t = Math.max(40, Math.min(maxDist, tGround));
    return new THREE.Vector3(apex.x + dx * t, groundY + 0.8, apex.z + dz * t);
  });

  const group = new THREE.Group();
  group.name = `frustum-${sensor.id || 'sensor'}`;

  // Projected homography footprint quad
  const [p0, p1, p2, p3] = footprintPts;
  const quadPos = new Float32Array([
    p0.x, p0.y, p0.z,
    p1.x, p1.y, p1.z,
    p2.x, p2.y, p2.z,
    p0.x, p0.y, p0.z,
    p2.x, p2.y, p2.z,
    p3.x, p3.y, p3.z,
  ]);
  const quadUv = new Float32Array([
    0, 1,
    1, 1,
    1, 0,
    0, 1,
    1, 0,
    0, 0,
  ]);
  const quadGeom = new THREE.BufferGeometry();
  quadGeom.setAttribute('position', new THREE.BufferAttribute(quadPos, 3));
  quadGeom.setAttribute('uv', new THREE.BufferAttribute(quadUv, 2));
  const tex = makeScanGridTexture(color);
  const quadMat = new THREE.MeshBasicMaterial({
    color,
    map: tex || undefined,
    transparent: true,
    opacity: opts.opacity ?? 0.42,
    side: THREE.DoubleSide,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -5,
    polygonOffsetUnits: -5,
  });
  const quadMesh = new THREE.Mesh(quadGeom, quadMat);
  quadMesh.renderOrder = 8;
  group.add(quadMesh);

  // Frustum pyramid rays + ground outline
  const rayCoords = [];
  for (const pt of footprintPts) {
    rayCoords.push(apex.x, apex.y, apex.z, pt.x, pt.y, pt.z);
  }
  for (let i = 0; i < 4; i++) {
    const a = footprintPts[i];
    const b = footprintPts[(i + 1) % 4];
    rayCoords.push(a.x, a.y, a.z, b.x, b.y, b.z);
  }
  const edgeGeom = new THREE.BufferGeometry();
  edgeGeom.setAttribute('position', new THREE.Float32BufferAttribute(rayCoords, 3));
  const edgeMat = new THREE.LineBasicMaterial({
    color,
    transparent: true,
    opacity: 0.65,
  });
  group.add(new THREE.LineSegments(edgeGeom, edgeMat));

  return group;
}

/**
 * Structa-inspired articulated hero-parcel compound twin for defended high-value assets.
 */
export function createHeroParcelTwin(asset = {}, opts = {}) {
  const accentColor = opts.accentColor ?? 0xf472b6;
  const scale = Number(opts.scale ?? 1);
  const group = new THREE.Group();
  group.name = `hero-parcel-${asset.id || 'asset'}`;

  const concreteMat = new THREE.MeshStandardMaterial({
    color: 0x334155,
    roughness: 0.78,
    metalness: 0.12,
  });
  const wallMat = new THREE.MeshStandardMaterial({
    color: 0x475569,
    roughness: 0.55,
    metalness: 0.25,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: accentColor,
    emissive: accentColor,
    emissiveIntensity: 0.45,
    roughness: 0.3,
  });

  // Security apron plinth
  const plinth = new THREE.Mesh(new THREE.BoxGeometry(84, 3, 68), concreteMat);
  plinth.position.y = 1.5;
  group.add(plinth);

  // Perimeter security berms (4 segments around compound)
  const bermNS = new THREE.BoxGeometry(86, 6, 3);
  const northBerm = new THREE.Mesh(bermNS, wallMat);
  northBerm.position.set(0, 4.5, -33.5);
  const southBerm = new THREE.Mesh(bermNS, wallMat);
  southBerm.position.set(0, 4.5, 33.5);
  group.add(northBerm, southBerm);

  const bermEW = new THREE.BoxGeometry(3, 6, 64);
  const westBerm = new THREE.Mesh(bermEW, wallMat);
  westBerm.position.set(-41.5, 4.5, 0);
  const eastBerm = new THREE.Mesh(bermEW, wallMat);
  eastBerm.position.set(41.5, 4.5, 0);
  group.add(westBerm, eastBerm);

  // Main reinforced C2 citadel block + roof parapet
  const bunker = new THREE.Mesh(new THREE.BoxGeometry(36, 28, 24), wallMat);
  bunker.position.set(-10, 17, -4);
  group.add(bunker);

  const parapet = new THREE.Mesh(new THREE.BoxGeometry(38, 3, 26), accentMat);
  parapet.position.set(-10, 32.5, -4);
  group.add(parapet);

  // Comms / EW mast + elevated radome cupola
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 3.2, 18, 12), concreteMat);
  mast.position.set(-10, 43, -4);
  group.add(mast);

  const radome = new THREE.Mesh(new THREE.SphereGeometry(6.5, 16, 12), accentMat);
  radome.position.set(-10, 54, -4);
  group.add(radome);

  // Secondary munitions / power shelter + helipad ring
  const annex = new THREE.Mesh(new THREE.BoxGeometry(18, 14, 18), concreteMat);
  annex.position.set(22, 10, -14);
  group.add(annex);

  const pad = new THREE.Mesh(
    new THREE.RingGeometry(9, 13, 24),
    new THREE.MeshBasicMaterial({ color: accentColor, side: THREE.DoubleSide }),
  );
  pad.rotation.x = -Math.PI / 2;
  pad.position.set(20, 3.3, 14);
  group.add(pad);

  if (scale !== 1) group.scale.setScalar(scale);
  return group;
}

/**
 * Compact 2D "Active Zone" orthographic minimap HUD with actor blips and camera frustum marker.
 */
export function createActiveZoneMinimap(opts = {}) {
  const size = Number(opts.size ?? 140);
  const interactive = typeof opts.onFocusEnu === 'function';
  const wrap = document.createElement('div');
  wrap.className = 'active-zone-minimap hud-panel';
  if (interactive) {
    wrap.title = 'Active Zone — Click to focus 3D camera';
  }
  wrap.style.cssText = [
    'position:fixed',
    'left:max(444px, calc(100vw - 548px))',
    'top:12px',
    `width:${size}px`,
    `height:${size + 22}px`,
    'z-index:25',
    'border-radius:8px',
    'border:1px solid rgba(56,189,248,0.45)',
    'background:rgba(15,23,42,0.88)',
    'backdrop-filter:blur(6px)',
    'padding:4px',
    `pointer-events:${interactive ? 'auto' : 'none'}`,
    'box-shadow:0 8px 24px rgba(2,6,23,0.5)',
  ].join(';');

  const label = document.createElement('div');
  label.textContent = opts.title || 'Active Zone';
  label.style.cssText =
    'font:600 12px/1.2 ui-monospace,Consolas,monospace;color:#cbd5e1;text-align:center;margin-bottom:3px;pointer-events:none;';
  wrap.appendChild(label);

  const canvas = document.createElement('canvas');
  canvas.width = size - 8;
  canvas.height = size - 8;
  canvas.style.cssText = [
    'display:block',
    'width:100%',
    'height:calc(100% - 18px)',
    'border-radius:4px',
    interactive ? 'cursor:crosshair' : '',
  ].filter(Boolean).join(';');
  wrap.appendChild(canvas);

  const host = opts.container || (typeof document !== 'undefined' ? document.body : null);
  if (host) host.appendChild(wrap);

  const ctx = canvas.getContext('2d');
  let lastBounds = { eastMin: -12000, eastMax: 12000, northMin: -12000, northMax: 12000 };

  if (interactive) {
    canvas.addEventListener('click', (e) => {
      const rect = canvas.getBoundingClientRect();
      const u = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const v = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
      const eastMin = lastBounds.eastMin ?? -12000;
      const eastMax = lastBounds.eastMax ?? 12000;
      const northMin = lastBounds.northMin ?? -12000;
      const northMax = lastBounds.northMax ?? 12000;
      const east = eastMin + u * Math.max(100, eastMax - eastMin);
      const north = northMin + (1 - v) * Math.max(100, northMax - northMin);
      opts.onFocusEnu(east, north);
    });
  }

  function update(state = {}) {
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#090f1d';
    ctx.fillRect(0, 0, w, h);

    // Subtle grid
    ctx.strokeStyle = 'rgba(148,163,184,0.16)';
    ctx.lineWidth = 1;
    for (let g = 1; g < 4; g++) {
      ctx.beginPath();
      ctx.moveTo((w * g) / 4, 0);
      ctx.lineTo((w * g) / 4, h);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, (h * g) / 4);
      ctx.lineTo(w, (h * g) / 4);
      ctx.stroke();
    }

    const b = state.boundsEnu || { eastMin: -12000, eastMax: 12000, northMin: -12000, northMax: 12000 };
    lastBounds = b;
    const spanE = Math.max(100, (b.eastMax ?? 12000) - (b.eastMin ?? -12000));
    const spanN = Math.max(100, (b.northMax ?? 12000) - (b.northMin ?? -12000));
    const toXY = (east, north) => [
      ((east - (b.eastMin ?? -12000)) / spanE) * w,
      h - ((north - (b.northMin ?? -12000)) / spanN) * h,
    ];

    for (const site of state.sites || []) {
      const [x, y] = toXY(site.east, site.north);
      ctx.fillStyle = site.color || '#38bdf8';
      ctx.fillRect(x - 2.5, y - 2.5, 5, 5);
    }

    for (const actor of state.actors || []) {
      const [x, y] = toXY(actor.east, actor.north);
      ctx.fillStyle = actor.color || '#ef4444';
      ctx.beginPath();
      ctx.arc(x, y, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }

    if (state.cameraEnu) {
      const [cx, cy] = toXY(state.cameraEnu[0], state.cameraEnu[1]);
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(cx, cy, 4.5, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  function dispose() {
    wrap.remove();
  }

  return { el: wrap, update, dispose };
}
