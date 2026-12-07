import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Document, NodeIO, Primitive } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRMaterialsSpecular } from '@gltf-transform/extensions';
import sharp from 'sharp';
import { runBakeoffBenchmark } from '../src/benchmark.js';
import { getApprovedLicense, sanitizeHttpsReference, writeAssetBundle } from '../src/bundle.js';
import { selectStaticGlbOutput } from '../src/generate/adapters/fal.js';
import { OfflineFixtureModel3DAdapter } from '../src/generate/adapters/offline-fixture.js';
import { Trellis2LocalAdapter } from '../src/generate/adapters/trellis2-local.js';
import { AssetJobLedger, computeRequestKey } from '../src/generate/ledger.js';
import { runAssetGenerationJob } from '../src/generate/runner.js';
import { normalizeGlb } from '../src/normalize.js';
import { renderOrientationContactSheet, verifyCatalogOrientationInvariants } from '../src/orientation.js';
import { PROCEDURAL_SIM_ASSETS } from '../src/procedural-pack.js';
import { TEAM_ACCENT_MATERIAL_NAME } from '../src/team-accent.js';
import { findRepoRoot, validateStaticGltf } from '../src/validator.js';

async function buildHostileAiGlb(): Promise<Buffer> {
  const doc = new Document();
  const buf = doc.createBuffer();
  const scene = doc.createScene('Scene');
  doc.getRoot().setDefaultScene(scene);

  // Add unsupported KHR_materials_specular extension + oversized texture
  const specularExt = doc.createExtension(KHRMaterialsSpecular);
  const spec = specularExt.createSpecular().setSpecularFactor(0.9);
  const patternedSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="2048" height="2048"><rect width="2048" height="2048" fill="#d2783c"/><rect x="0" y="0" width="1024" height="1024" fill="#3a506b"/><rect x="1024" y="1024" width="1024" height="1024" fill="#3a506b"/></svg>`;
  const oversizedPng = await sharp(Buffer.from(patternedSvg)).png().toBuffer();
  const tex = doc.createTexture('ai-albedo').setImage(new Uint8Array(oversizedPng)).setMimeType('image/png').setURI('');
  const mat = doc
    .createMaterial('ai-specular-mat')
    .setBaseColorFactor([1, 1, 1, 1])
    .setBaseColorTexture(tex)
    .setRoughnessFactor(0.05)
    .setExtension('KHR_materials_specular', spec);

  // Build dense grid mesh (~6,400 triangles > sim-tactical-lod1 5,000 limit) offset below Y=0
  const grid = 40; // 40 * 40 * 2 * 2 = 6,400 triangles across two layers
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let layer = 0; layer < 2; layer++) {
    const base = positions.length / 3;
    const yOff = -12 + layer * 4;
    for (let j = 0; j <= grid; j++) {
      for (let i = 0; i <= grid; i++) {
        positions.push(i * 0.25 + 7, yOff + Math.sin(i * 0.3) * 0.4, j * 0.25 - 3);
        uvs.push(i / grid, j / grid);
      }
    }
    for (let j = 0; j < grid; j++) {
      for (let i = 0; i < grid; i++) {
        const a = base + j * (grid + 1) + i;
        const b = a + 1;
        const c = a + (grid + 1);
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }
  }

  const mesh = doc.createMesh('dense-ai-prop');
  const prim = doc
    .createPrimitive()
    .setMode(Primitive.Mode.TRIANGLES)
    .setMaterial(mat)
    .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(new Float32Array(positions)).setBuffer(buf))
    .setAttribute('TEXCOORD_0', doc.createAccessor().setType('VEC2').setArray(new Float32Array(uvs)).setBuffer(buf))
    .setIndices(doc.createAccessor().setType('SCALAR').setArray(new Uint16Array(indices)).setBuffer(buf));
  mesh.addPrimitive(prim);

  // Add camera + animation (both rejected by EMAD static validator)
  const cam = doc.createCamera('preview-cam');
  const node = doc.createNode('ai-root').setMesh(mesh).setCamera(cam).setTranslation([3, -5, 2]);
  scene.addChild(node);
  doc.createAnimation('idle-spin');

  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const bytes = await io.writeBinary(doc);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

test('normalizeGlb strips unsupported extensions/animations, simplifies to LOD budget, grounds pivot, and passes validate.mjs with zero warnings', async () => {
  const hostile = await buildHostileAiGlb();

  // Prove raw input fails EMAD's strict static validator
  await assert.rejects(() => validateStaticGltf(hostile, 'model/gltf-binary'), /unsupported_extension|static_profile_only/);

  const res = await normalizeGlb(hostile, {
    profile: 'sim-tactical-lod1',
    pivot: 'ground',
    referenceDimensions: { heightM: 2.0 },
  });

  assert.equal(res.validation.warnings.length, 0);
  assert.ok(res.validation.triangles <= 5000, `expected <= 5000 tris, got ${res.validation.triangles}`);
  assert.ok(res.glb.byteLength <= 1_572_864);
  assert.ok(res.report.removedExtensions.includes('KHR_materials_specular'));
  assert.equal(res.report.strippedAnimations, 1);
  assert.equal(res.report.strippedCameras, 1);
  assert.ok(res.report.simplifyPasses >= 1);
  assert.ok(res.validation.decodedTexturePixels <= 2_097_152);
  assert.ok(Math.abs(res.validation.bounds.min[1]) < 1e-3, `ground pivot min.y should be 0, got ${res.validation.bounds.min[1]}`);
  assert.ok(Math.abs(res.validation.bounds.max[1] - 2.0) < 0.05, `height should scale to 2.0m, got ${res.validation.bounds.max[1]}`);
  assert.equal(res.report.dimensionalCheck.withinTolerance, true);
});

test('sanitizeHttpsReference strips expiring query params/fragments and license policy enforces allowlist', () => {
  const clean = sanitizeHttpsReference('https://fal.ai/models/meshy/v7.1/image-to-3d?token=abc123#frag');
  assert.equal(clean, 'https://fal.ai/models/meshy/v7.1/image-to-3d');
  assert.throws(() => sanitizeHttpsReference('http://insecure.example/model.glb'), /https/);

  const owned = getApprovedLicense('emad-project-owned');
  assert.equal(owned.archivePermission, 'perpetual');
  assert.throws(() => getApprovedLicense('unreviewed-random-provider'), /not in configs/);
});

test('selectStaticGlbOutput prefers pbr/base static GLBs and skips rigged/animation outputs', () => {
  const chosen = selectStaticGlbOutput({
    jobId: 'job_1',
    url: 'https://cdn.example/fallback.fbx',
    format: 'fbx',
    files: [
      { url: 'https://cdn.example/anim.glb', format: 'glb', role: 'animation' },
      { url: 'https://cdn.example/rigged.glb', format: 'glb', role: 'rigged' },
      { url: 'https://cdn.example/base.glb', format: 'glb', role: 'base' },
      { url: 'https://cdn.example/pbr.glb', format: 'glb', role: 'pbr' },
    ],
  });
  assert.equal(chosen.url, 'https://cdn.example/pbr.glb');
  assert.equal(chosen.role, 'pbr');
});

test('runAssetGenerationJob uses TanStack generate3DModel, caches by requestKey, resumes in-flight jobs, and guards crashed submissions', async () => {
  const work = mkdtempSync(join(tmpdir(), 'emad-asset-ledger-'));
  try {
    const ledgerDir = join(work, 'ledger');
    const outDir = join(work, 'bundles');
    const adapter = new OfflineFixtureModel3DAdapter({ proceduralRole: 'traffic_cone', pollsBeforeComplete: 2 });

    // 1. Fresh run submits once and writes validated bundle
    const first = await runAssetGenerationJob({
      adapterKind: 'offline-fixture',
      customAdapter: adapter,
      model: adapter.model,
      assetSlug: 'cone-trial',
      displayName: 'Trial Traffic Cone',
      promptText: 'orange municipal cone',
      licensePolicyKey: 'emad-project-owned',
      outDir,
      ledgerDir,
      pollIntervalMs: 5,
      normalizeOptions: { profile: 'sim-prop-lod0', pivot: 'ground', referenceDimensions: { heightM: 0.75 } },
    });
    assert.equal(first.reusedCache, false);
    assert.equal(adapter.submittedCount, 1);
    assert.equal(first.record.stage, 'VALIDATED');
    assert.equal(existsSync(first.modelPath), true);
    assert.equal(first.bundle.validation.warnings.length, 0);

    // 2. Identical re-invocation reuses validated bundle with ZERO new provider submissions
    const second = await runAssetGenerationJob({
      adapterKind: 'offline-fixture',
      customAdapter: adapter,
      model: adapter.model,
      assetSlug: 'cone-trial',
      displayName: 'Trial Traffic Cone',
      promptText: 'orange municipal cone',
      licensePolicyKey: 'emad-project-owned',
      outDir,
      ledgerDir,
      pollIntervalMs: 5,
      normalizeOptions: { profile: 'sim-prop-lod0', pivot: 'ground', referenceDimensions: { heightM: 0.75 } },
    });
    assert.equal(second.reusedCache, true);
    assert.equal(adapter.submittedCount, 1);

    // 3. Crashed RESERVED record without providerJobId triggers RECONCILE_REQUIRED
    const ledger = new AssetJobLedger(ledgerDir);
    const crashedKey = computeRequestKey({
      adapter: adapter.name,
      model: adapter.model,
      task: 'text-to-3d',
      promptText: 'crashed submission',
      referenceSha256s: [],
    });
    ledger.save({
      schema: 'emad.asset-job.v1',
      requestKey: crashedKey,
      adapter: adapter.name,
      model: adapter.model,
      task: 'text-to-3d',
      assetSlug: 'crashed',
      displayName: 'Crashed',
      stage: 'RESERVED',
      referenceSha256s: [],
      attempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await assert.rejects(
      () =>
        runAssetGenerationJob({
          adapterKind: 'offline-fixture',
          customAdapter: adapter,
          model: adapter.model,
          assetSlug: 'crashed',
          displayName: 'Crashed',
          promptText: 'crashed submission',
          licensePolicyKey: 'emad-project-owned',
          outDir,
          ledgerDir,
          pollIntervalMs: 5,
        }),
      /without a persisted providerJobId/,
    );

    // 4. Aborting mid-poll cancels remote job and records CANCELLED
    const slowAdapter = new OfflineFixtureModel3DAdapter({ proceduralRole: 'traffic_cone', pollsBeforeComplete: 50 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () =>
        runAssetGenerationJob({
          adapterKind: 'offline-fixture',
          customAdapter: slowAdapter,
          model: slowAdapter.model,
          assetSlug: 'aborted-job',
          displayName: 'Aborted Job',
          promptText: 'abort test',
          licensePolicyKey: 'emad-project-owned',
          outDir,
          ledgerDir,
          pollIntervalMs: 25,
          abortSignal: ac.signal,
        }),
      /cancelled|abort/i,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('Trellis2LocalAdapter runs end-to-end against a private GPU queue HTTP contract', async () => {
  const work = mkdtempSync(join(tmpdir(), 'emad-trellis2-'));
  const barrierSpec = PROCEDURAL_SIM_ASSETS.find((a) => a.role === 'municipal_barrier_clean')!;
  const fixtureGlb = await barrierSpec.buildRawGlb();

  let pollCount = 0;
  let seenAuth = '';
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    seenAuth = headers.get('authorization') ?? seenAuth;

    if (method === 'POST' && url.endsWith('/v1/jobs')) {
      return new Response(JSON.stringify({ jobId: 'trellis_local_001' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'GET' && url.endsWith('/v1/jobs/trellis_local_001')) {
      pollCount++;
      return new Response(
        JSON.stringify({ status: pollCount >= 2 ? 'completed' : 'processing', progress: pollCount >= 2 ? 100 : 50 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (method === 'GET' && url.endsWith('/v1/jobs/trellis_local_001/result')) {
      return new Response(JSON.stringify({ url: '/v1/jobs/trellis_local_001/model.glb', format: 'glb' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'GET' && url.endsWith('/v1/jobs/trellis_local_001/model.glb')) {
      return new Response(new Uint8Array(fixtureGlb), {
        status: 200,
        headers: { 'Content-Type': 'model/gltf-binary' },
      });
    }
    return new Response('Not found', { status: 404 });
  };

  try {
    const adapter = new Trellis2LocalAdapter({
      baseUrl: 'http://trellis2.internal:8890',
      apiKey: 'local-gpu-secret',
      fetchFn: mockFetch,
    });
    const outcome = await runAssetGenerationJob({
      adapterKind: 'trellis2-local',
      customAdapter: adapter,
      fetchFn: mockFetch,
      model: adapter.model,
      assetSlug: 'riyadh-barrier-private',
      displayName: 'Riyadh Barrier (Private TRELLIS.2)',
      promptText: 'municipal road barrier',
      licensePolicyKey: 'trellis2-local-internal',
      outDir: join(work, 'bundles'),
      ledgerDir: join(work, 'ledger'),
      pollIntervalMs: 5,
      normalizeOptions: { profile: 'sim-prop-lod0', pivot: 'ground', referenceDimensions: { heightM: 1.05 } },
    });

    assert.equal(outcome.record.stage, 'VALIDATED');
    assert.equal(outcome.record.providerJobId, 'trellis_local_001');
    assert.equal(seenAuth, 'Bearer local-gpu-secret');
    assert.equal(outcome.bundle.validation.warnings.length, 0);
    assert.equal(outcome.bundle.uploadInputTemplate.license.licenseId, 'TRELLIS-MIT-LOCAL');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('runBakeoffBenchmark evaluates all cohort assets offline and existing EMAD local GLBs normalize cleanly', async () => {
  const work = mkdtempSync(join(tmpdir(), 'emad-bakeoff-'));
  try {
    const res = await runBakeoffBenchmark({ outDir: work, adapterKind: 'offline-fixture' });
    assert.equal(res.results.length, 4);
    for (const r of res.results) {
      assert.equal(r.passed, true, `expected ${r.slug} to pass bake-off`);
      assert.equal(r.warnings.length, 0);
      assert.equal(r.withinTolerance, true);
    }
    assert.equal(existsSync(res.jsonPath), true);
    assert.equal(existsSync(res.markdownPath), true);

    // Also verify existing EMAD static geometry files in private/local/data/ if present on disk
    const repoRoot = findRepoRoot();
    for (const rel of ['private/local/data/fixed-wing.glb', 'private/local/data/uav.glb', 'private/local/data/sensor.glb']) {
      const full = resolve(repoRoot, rel);
      if (!existsSync(full)) continue;
      const norm = await normalizeGlb(readFileSync(full), { profile: 'sim-tactical-lod1', pivot: 'ground' });
      assert.equal(norm.validation.warnings.length, 0, `${rel} had warnings`);
      const staged = writeAssetBundle(norm, {
        outDir: join(work, 'local-staged'),
        assetSlug: rel.split('/').pop()!.replace('.glb', ''),
        displayName: rel,
        licensePolicyKey: 'emad-project-owned',
        sourceReference: 'https://emad.local/authoring/private-local-data',
      });
      assert.equal(existsSync(staged.bundlePath), true);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('normalizeGlb attaches untextured emad_team_accent geometry across presets within LOD caps and with zero validator warnings', async () => {
  const missileGlb = await PROCEDURAL_SIM_ASSETS.find((a) => a.role === 'interceptor')!.buildRawGlb();
  const resMissile = await normalizeGlb(missileGlb, {
    profile: 'sim-tactical-lod1',
    pivot: 'center',
    referenceDimensions: { lengthM: 6.3 },
    teamAccent: 'missile_band',
  });
  assert.equal(resMissile.validation.warnings.length, 0);
  assert.ok(resMissile.validation.triangles <= 5000);
  assert.ok(resMissile.validation.materials.some((m) => m.name === TEAM_ACCENT_MATERIAL_NAME));

  const radarGlb = await PROCEDURAL_SIM_ASSETS.find((a) => a.role === 'radar')!.buildRawGlb();
  const resRadar = await normalizeGlb(radarGlb, {
    profile: 'sim-tactical-lod1',
    pivot: 'ground',
    referenceDimensions: { heightM: 7.5 },
    teamAccent: 'ground_beacon',
  });
  assert.equal(resRadar.validation.warnings.length, 0);
  assert.ok(resRadar.validation.triangles <= 5000);
  assert.ok(resRadar.validation.materials.some((m) => m.name === TEAM_ACCENT_MATERIAL_NAME));

  const shipGlb = await PROCEDURAL_SIM_ASSETS.find((a) => a.role === 'commercial_vessel')!.buildRawGlb();
  const resShip = await normalizeGlb(shipGlb, {
    profile: 'sim-tactical-lod1',
    pivot: 'ground',
    referenceDimensions: { lengthM: 85.0 },
    teamAccent: 'naval_nav',
  });
  assert.equal(resShip.validation.warnings.length, 0);
  assert.ok(resShip.validation.triangles <= 5000);
  assert.ok(resShip.validation.materials.some((m) => m.name === TEAM_ACCENT_MATERIAL_NAME));
});

test('committed models/sim_assets catalog passes orientation, pivot, proportion, and team-accent invariants with contact sheet export', async () => {
  const repoRoot = findRepoRoot();
  const catalogDir = resolve(repoRoot, 'models/sim_assets');
  const manifestPath = resolve(catalogDir, 'manifest.json');
  const check = verifyCatalogOrientationInvariants(manifestPath);
  assert.equal(check.checked, 17);
  assert.equal(check.ok, true, `orientation invariant failures: ${JSON.stringify(check.failures)}`);

  const work = mkdtempSync(join(tmpdir(), 'emad-orient-sheet-'));
  try {
    const outPng = join(work, 'orientations.png');
    const rendered = await renderOrientationContactSheet({ catalogDir, outPngPath: outPng, all: true });
    assert.equal(rendered.rolesRendered.length, 17);
    assert.equal(existsSync(outPng), true);
    assert.ok(readFileSync(outPng).byteLength > 10_000);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
