import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runAssetGenerationJob, type AdapterKind } from './generate/runner.js';
import type { AssetProfileId, ReferenceDimensions } from './profiles.js';
import { findRepoRoot } from './validator.js';

export interface BakeoffCohortItem {
  slug: string;
  displayName: string;
  role: string;
  profile: AssetProfileId;
  promptText: string;
  referenceDimensions: ReferenceDimensions;
  licensePolicyKey: string;
}

export const BAKEOFF_COHORT: BakeoffCohortItem[] = [
  {
    slug: 'traffic-cone',
    displayName: 'Bake-Off Asset A: Simple Traffic Cone',
    role: 'traffic_cone',
    profile: 'sim-prop-lod0',
    promptText: 'Orange highway traffic cone with square rubber base and reflective white collar, matte finish, clean geometry',
    referenceDimensions: { heightM: 0.75, widthM: 0.38, lengthM: 0.38, maxRelativeError: 0.05 },
    licensePolicyKey: 'emad-project-owned',
  },
  {
    slug: 'municipal-barrier-clean',
    displayName: 'Bake-Off Asset B: Riyadh Municipal Road Barrier (Clean)',
    role: 'municipal_barrier_clean',
    profile: 'sim-prop-lod0',
    promptText: 'Concrete municipal road closure barrier with red and white chevron top stripe, clean dry finish',
    referenceDimensions: { heightM: 1.05, widthM: 2.0, lengthM: 0.62, maxRelativeError: 0.05 },
    licensePolicyKey: 'emad-project-owned',
  },
  {
    slug: 'municipal-barrier-dusty',
    displayName: 'Bake-Off Asset B2: Riyadh Municipal Road Barrier (Dusty)',
    role: 'municipal_barrier_dusty',
    profile: 'sim-prop-lod0',
    promptText: 'Concrete municipal road closure barrier weathered with desert dust and faded hazard stripes',
    referenceDimensions: { heightM: 1.05, widthM: 2.0, lengthM: 0.62, maxRelativeError: 0.05 },
    licensePolicyKey: 'emad-project-owned',
  },
  {
    slug: 'shorad-tactical',
    displayName: 'Bake-Off Asset C: Mobile SHORAD Tactical Unit',
    role: 'tier2_shorad',
    profile: 'sim-tactical-lod1',
    promptText: 'Armored mobile short-range air defense vehicle with top search radar and side missile pods, low-poly simulation model',
    referenceDimensions: { heightM: 3.88, maxRelativeError: 0.05 },
    licensePolicyKey: 'emad-project-owned',
  },
];

export interface BakeoffEntryResult {
  slug: string;
  adapter: AdapterKind;
  model: string;
  profile: AssetProfileId;
  passed: boolean;
  bytes: number;
  triangles: number;
  vertices: number;
  decodedTexturePixels: number;
  warnings: string[];
  maxDimensionalErrorPct: number;
  withinTolerance: boolean;
  elapsedMs: number;
  sha256: string;
  bundlePath: string;
}

export async function runBakeoffBenchmark(opts: {
  outDir: string;
  adapterKind?: AdapterKind;
  model?: string;
  licensePolicyKey?: string;
  repoRoot?: string;
}): Promise<{ jsonPath: string; markdownPath: string; results: BakeoffEntryResult[] }> {
  const repoRoot = opts.repoRoot ?? findRepoRoot();
  const outDir = resolve(repoRoot, opts.outDir);
  const ledgerDir = resolve(outDir, 'ledger');
  const bundlesDir = resolve(outDir, 'bundles');
  mkdirSync(outDir, { recursive: true });

  const adapterKind: AdapterKind = opts.adapterKind ?? 'offline-fixture';
  const model = opts.model ?? (adapterKind === 'fal' ? 'hunyuan3d-v3.1-pro' : 'emad/offline-fixture-3d');
  const results: BakeoffEntryResult[] = [];

  for (const item of BAKEOFF_COHORT) {
    const t0 = performance.now();
    const outcome = await runAssetGenerationJob({
      adapterKind,
      model,
      assetSlug: item.slug,
      displayName: item.displayName,
      role: item.role,
      promptText: item.promptText,
      licensePolicyKey: opts.licensePolicyKey ?? item.licensePolicyKey,
      outDir: bundlesDir,
      ledgerDir,
      offlineProceduralRole: item.role,
      normalizeOptions: {
        profile: item.profile,
        pivot: 'ground',
        referenceDimensions: item.referenceDimensions,
      },
      repoRoot,
    });
    const elapsedMs = Math.round(performance.now() - t0);
    const norm = outcome.bundle.normalization;
    const val = outcome.bundle.validation;

    results.push({
      slug: item.slug,
      adapter: adapterKind,
      model,
      profile: item.profile,
      passed: val.warnings.length === 0 && norm.dimensionalCheck.withinTolerance,
      bytes: norm.outputBytes,
      triangles: val.triangles,
      vertices: val.vertices,
      decodedTexturePixels: val.decodedTexturePixels,
      warnings: val.warnings,
      maxDimensionalErrorPct: norm.dimensionalCheck.maxErrorPct,
      withinTolerance: norm.dimensionalCheck.withinTolerance,
      elapsedMs,
      sha256: norm.outputSha256,
      bundlePath: outcome.bundlePath,
    });
  }

  const jsonPath = resolve(outDir, 'bakeoff-results.json');
  writeFileSync(
    jsonPath,
    JSON.stringify({ schema: 'emad.asset-bakeoff.v1', generatedAt: new Date().toISOString(), results }, null, 2) + '\n',
    'utf8',
  );

  const lines = [
    '# EMAD 3D Asset Pipeline Bake-Off Scorecard',
    '',
    `Adapter: \`${adapterKind}\` · Model: \`${model}\``,
    '',
    '| Asset | Profile | Bytes | Triangles | Decoded Pixels | Max Dim Error % | Warnings | Status |',
    '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |',
    ...results.map(
      (r) =>
        `| ${r.slug} | \`${r.profile}\` | ${r.bytes.toLocaleString()} | ${r.triangles.toLocaleString()} | ${r.decodedTexturePixels.toLocaleString()} | ${r.maxDimensionalErrorPct}% | ${r.warnings.length} | ${r.passed ? 'PASS' : 'REVIEW'} |`,
    ),
    '',
  ];
  const markdownPath = resolve(outDir, 'bakeoff-scorecard.md');
  writeFileSync(markdownPath, lines.join('\n'), 'utf8');
  return { jsonPath, markdownPath, results };
}
