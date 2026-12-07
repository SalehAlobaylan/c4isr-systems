import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getApprovedLicense } from './bundle.js';
import { normalizeGlb, NORMALIZER_RECIPE_VERSION } from './normalize.js';
import { PROCEDURAL_SIM_ASSETS } from './procedural-pack.js';
import type { AssetProfileId, ForwardAxis, PivotMode, UpAxis } from './profiles.js';
import { TEAM_ACCENT_MATERIAL_NAME, type TeamAccentPreset } from './team-accent.js';
import { findRepoRoot } from './validator.js';

interface OverrideMetaSidecar {
  sourceOrigin?: string;
  licenseId?: string;
  forwardAxis?: ForwardAxis;
  upAxis?: UpAxis;
  referenceHeightM?: number;
  referenceLengthM?: number;
  tintTargets?: string[];
  teamAccent?: TeamAccentPreset;
  usePngTextures?: boolean;
}

export const SIM_CATALOG_SCHEMA = 'emad.sim-asset-catalog.v1';

export interface SimCatalogEntry {
  role: string;
  displayName: string;
  file: string;
  sha256: string;
  bytes: number;
  triangles: number;
  vertices: number;
  textureCount: number;
  decodedTexturePixels: number;
  profile: AssetProfileId;
  pivot: PivotMode;
  boundsM: {
    widthX: number;
    heightY: number;
    lengthZ: number;
    min: [number, number, number];
    max: [number, number, number];
  };
  tacticalScaleDefault: number;
  trueMetricScale: 1.0;
  tintTargets: string[];
  sourceOrigin: string;
  licenseId: string;
  fidelity: 'visual_only';
  computationalUse: false;
}

export interface SimAssetCatalogManifest {
  schema: typeof SIM_CATALOG_SCHEMA;
  generatedAt: string;
  recipeVersion: string;
  assets: Record<string, SimCatalogEntry>;
}

export interface SyncSimCatalogOptions {
  repoRoot?: string;
  outDir?: string;
  /** When true, normalizes cleared EMAD project-owned local GLBs in private/local/data/ if present. */
  useLocalEmadSources?: boolean;
  /** Optional directory containing approved override GLBs named <role>.glb */
  overridesDir?: string;
}

export async function syncSimAssetCatalog(
  opts: SyncSimCatalogOptions = {},
): Promise<{ manifestPath: string; manifest: SimAssetCatalogManifest }> {
  const repoRoot = opts.repoRoot ?? findRepoRoot();
  const outDir = resolve(repoRoot, opts.outDir ?? 'models/sim_assets');
  const overridesDir = opts.overridesDir
    ? resolve(repoRoot, opts.overridesDir)
    : resolve(repoRoot, 'private/asset-authoring/approved-overrides');
  mkdirSync(outDir, { recursive: true });

  const ownedLicense = getApprovedLicense('emad-project-owned', repoRoot);
  const assets: Record<string, SimCatalogEntry> = {};

  for (const spec of PROCEDURAL_SIM_ASSETS) {
    let rawGlb: Buffer;
    let sourceOrigin = 'emad-procedural-baseline-v1';
    let licenseId = ownedLicense.licenseId;
    let forwardAxis: ForwardAxis | undefined;
    let upAxis: UpAxis | undefined;
    let referenceHeightM = spec.referenceHeightM;
    let referenceLengthM = spec.referenceLengthM;
    let tintTargets = [...spec.tintTargets];
    let teamAccent: TeamAccentPreset = spec.teamAccent;
    let forcePngTextures = spec.role.startsWith('municipal_barrier');

    const overridePath = resolve(overridesDir, `${spec.role}.glb`);
    const overrideMetaPath = resolve(overridesDir, `${spec.role}.meta.json`);
    const localPath = spec.localSourceRelPath ? resolve(repoRoot, spec.localSourceRelPath) : null;

    if (existsSync(overridePath)) {
      rawGlb = readFileSync(overridePath);
      sourceOrigin = `approved-override:${spec.role}.glb`;
      forcePngTextures = false;
      if (existsSync(overrideMetaPath)) {
        const meta = JSON.parse(readFileSync(overrideMetaPath, 'utf8')) as OverrideMetaSidecar;
        if (meta.sourceOrigin) sourceOrigin = meta.sourceOrigin;
        if (meta.licenseId) licenseId = meta.licenseId;
        if (meta.forwardAxis) forwardAxis = meta.forwardAxis;
        if (meta.upAxis) upAxis = meta.upAxis;
        if (meta.referenceHeightM !== undefined || meta.referenceLengthM !== undefined) {
          referenceHeightM = meta.referenceHeightM;
          referenceLengthM = meta.referenceLengthM;
        }
        if (Array.isArray(meta.tintTargets)) tintTargets = [...meta.tintTargets];
        if (meta.teamAccent) teamAccent = meta.teamAccent;
        if (typeof meta.usePngTextures === 'boolean') forcePngTextures = meta.usePngTextures;
      }
    } else if (opts.useLocalEmadSources && localPath && existsSync(localPath)) {
      rawGlb = readFileSync(localPath);
      sourceOrigin = spec.localSourceRelPath!;
    } else {
      rawGlb = await spec.buildRawGlb();
    }

    if (teamAccent !== 'none' && !tintTargets.includes(TEAM_ACCENT_MATERIAL_NAME)) {
      tintTargets = [...tintTargets, TEAM_ACCENT_MATERIAL_NAME];
    }

    const result = await normalizeGlb(rawGlb, {
      profile: spec.profile,
      pivot: spec.pivot,
      forwardAxis,
      upAxis,
      teamAccent,
      referenceDimensions: {
        heightM: referenceHeightM,
        lengthM: referenceLengthM,
      },
      forcePngTextures,
    });

    const filename = `${spec.role}.glb`;
    writeFileSync(resolve(outDir, filename), result.glb);

    const b = result.validation.bounds;
    assets[spec.role] = {
      role: spec.role,
      displayName: spec.displayName,
      file: filename,
      sha256: result.report.outputSha256,
      bytes: result.report.outputBytes,
      triangles: result.validation.triangles,
      vertices: result.validation.vertices,
      textureCount: result.validation.textureCount,
      decodedTexturePixels: result.validation.decodedTexturePixels,
      profile: spec.profile,
      pivot: spec.pivot,
      boundsM: {
        widthX: Number((b.max[0] - b.min[0]).toFixed(4)),
        heightY: Number((b.max[1] - b.min[1]).toFixed(4)),
        lengthZ: Number((b.max[2] - b.min[2]).toFixed(4)),
        min: b.min,
        max: b.max,
      },
      tacticalScaleDefault: spec.tacticalScaleDefault,
      trueMetricScale: 1.0,
      tintTargets,
      sourceOrigin,
      licenseId,
      fidelity: 'visual_only',
      computationalUse: false,
    };
  }

  const manifest: SimAssetCatalogManifest = {
    schema: SIM_CATALOG_SCHEMA,
    generatedAt: new Date().toISOString(),
    recipeVersion: NORMALIZER_RECIPE_VERSION,
    assets,
  };
  const manifestPath = resolve(outDir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { manifestPath, manifest };
}
