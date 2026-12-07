import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { NormalizeRecipeReport, NormalizeResult } from './normalize.js';
import { findRepoRoot, sha256Hex, type EmadValidationReport } from './validator.js';

export const BUNDLE_SCHEMA = 'emad.asset-authoring-bundle.v1';
export const MODELASSETS_MAX_BYTES = 16 * 1024 * 1024;

export interface ApprovedLicenseRecord {
  id: string;
  licenseId: string;
  termsUrl: string;
  attribution: string;
  legalBasis: string;
  allowStorage: boolean;
  allowSimulation: boolean;
  allowRedistribution: boolean;
  archivePermission: 'perpetual';
}

export interface ApprovedLicenseCatalog {
  schema: string;
  licenses: Record<string, ApprovedLicenseRecord>;
}

export interface ModelAssetsUploadInputTemplate {
  sourceVersion: string;
  requestKey: string;
  name: string;
  kind: 'MODEL';
  sha256: string;
  bytes: number;
  mediaType: 'model/gltf-binary';
  sourceReference: string;
  provenance: string;
  license: ApprovedLicenseRecord;
}

export interface AssetAuthoringBundle {
  schema: typeof BUNDLE_SCHEMA;
  createdAt: string;
  assetSlug: string;
  role?: string;
  modelFile: string;
  validationFile: string;
  normalization: NormalizeRecipeReport;
  validation: EmadValidationReport;
  generationLineage?: {
    adapter: string;
    model: string;
    requestKey: string;
    providerJobId?: string;
    referenceSha256s: string[];
    rawAssetPath?: string;
    rawAssetSha256?: string;
    rawExceedsModelAssetsLimit?: boolean;
  };
  uploadInputTemplate: ModelAssetsUploadInputTemplate;
}

export function loadApprovedLicenses(repoRoot = findRepoRoot()): ApprovedLicenseCatalog {
  const path = resolve(repoRoot, 'configs/approved-3d-licenses.json');
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as ApprovedLicenseCatalog;
  if (!parsed || typeof parsed.licenses !== 'object') {
    throw new Error(`Invalid license policy catalog at ${path}`);
  }
  return parsed;
}

export function getApprovedLicense(policyKey: string, repoRoot = findRepoRoot()): ApprovedLicenseRecord {
  const catalog = loadApprovedLicenses(repoRoot);
  const lic = catalog.licenses[policyKey];
  if (!lic) {
    throw new Error(
      `License policy "${policyKey}" is not in configs/approved-3d-licenses.json. Approved policies: ${Object.keys(catalog.licenses).join(', ')}`,
    );
  }
  // Mirror internal/modelassets/domain.go invariants
  if (!lic.allowStorage || !lic.allowSimulation || lic.archivePermission !== 'perpetual') {
    throw new Error(`License policy "${policyKey}" does not satisfy EMAD storage/simulation/perpetual rules`);
  }
  sanitizeHttpsReference(lic.termsUrl, 'license.termsUrl');
  return lic;
}

/**
 * Mirrors internal/modelassets/domain.go reference(v):
 * HTTPS only, non-empty host, no credentials, no query string, no fragment.
 */
export function sanitizeHttpsReference(rawUrl: string, label = 'sourceReference'): string {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`${label} must be a valid HTTPS URL (got "${rawUrl}")`);
  }
  if (u.protocol !== 'https:' || !u.hostname) {
    throw new Error(`${label} must use https:// with a valid hostname`);
  }
  u.username = '';
  u.password = '';
  u.search = '';
  u.hash = '';
  const cleaned = u.toString();
  if (cleaned.length > 2048) {
    throw new Error(`${label} exceeds 2048-character EMAD limit`);
  }
  return cleaned;
}

export function buildProvenanceText(parts: Record<string, string | number | boolean | string[] | undefined>): string {
  const tokens: string[] = [];
  for (const [k, v] of Object.entries(parts)) {
    if (v === undefined || v === '') continue;
    const text = Array.isArray(v) ? v.join(',') : String(v);
    if (!text) continue;
    tokens.push(`${k}=${text.replace(/[\r\0\n]+/g, ' ').trim()}`);
  }
  return tokens.join(' | ').slice(0, 1980);
}

export interface WriteBundleOptions {
  outDir: string;
  assetSlug: string;
  displayName: string;
  sourceVersion?: string;
  role?: string;
  licensePolicyKey: string;
  sourceReference: string;
  extraProvenance?: string;
  generationLineage?: AssetAuthoringBundle['generationLineage'];
  repoRoot?: string;
}

export function writeAssetBundle(
  normalized: NormalizeResult,
  opts: WriteBundleOptions,
): { bundleDir: string; bundlePath: string; modelPath: string; bundle: AssetAuthoringBundle } {
  const license = getApprovedLicense(opts.licensePolicyKey, opts.repoRoot);
  const safeRef = sanitizeHttpsReference(opts.sourceReference, 'sourceReference');
  if (normalized.glb.byteLength > MODELASSETS_MAX_BYTES) {
    throw new Error(`Normalized GLB exceeds EMAD modelassets 16 MiB upload limit (${normalized.glb.byteLength} bytes)`);
  }

  const slug = opts.assetSlug.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '') || 'asset';
  const shortSha = normalized.report.outputSha256.slice(0, 12);
  const bundleDir = resolve(opts.outDir, `${slug}-${shortSha}`);
  mkdirSync(bundleDir, { recursive: true });

  const provenance = buildProvenanceText({
    recipe: normalized.report.recipeVersion,
    profile: normalized.report.profileId,
    inputSha256: normalized.report.inputSha256,
    outputSha256: normalized.report.outputSha256,
    removedExt: normalized.report.removedExtensions.length ? normalized.report.removedExtensions : 'none',
    scale: normalized.report.appliedScaleFactor,
    pivot: normalized.report.appliedPivotMode,
    adapter: opts.generationLineage?.adapter,
    model: opts.generationLineage?.model,
    jobId: opts.generationLineage?.providerJobId,
    rawSha256: opts.generationLineage?.rawAssetSha256,
    refHashes: opts.generationLineage?.referenceSha256s,
    note: opts.extraProvenance,
  });

  const sourceVersion = opts.sourceVersion ?? '1';
  const requestKey = sha256Hex(
    `${slug}|${sourceVersion}|${normalized.report.outputSha256}|${license.id}`,
  ).slice(0, 64);

  const uploadInputTemplate: ModelAssetsUploadInputTemplate = {
    sourceVersion,
    requestKey,
    name: opts.displayName.slice(0, 200),
    kind: 'MODEL',
    sha256: normalized.report.outputSha256,
    bytes: normalized.glb.byteLength,
    mediaType: 'model/gltf-binary',
    sourceReference: safeRef,
    provenance,
    license,
  };

  const bundle: AssetAuthoringBundle = {
    schema: BUNDLE_SCHEMA,
    createdAt: new Date().toISOString(),
    assetSlug: slug,
    role: opts.role,
    modelFile: 'model.glb',
    validationFile: 'validation.json',
    normalization: normalized.report,
    validation: normalized.validation,
    generationLineage: opts.generationLineage,
    uploadInputTemplate,
  };

  const modelPath = resolve(bundleDir, 'model.glb');
  const validationPath = resolve(bundleDir, 'validation.json');
  const bundlePath = resolve(bundleDir, 'bundle.json');

  writeFileSync(modelPath, normalized.glb);
  writeFileSync(validationPath, JSON.stringify(normalized.validation, null, 2) + '\n', 'utf8');
  writeFileSync(bundlePath, JSON.stringify(bundle, null, 2) + '\n', 'utf8');

  return { bundleDir, bundlePath, modelPath, bundle };
}
