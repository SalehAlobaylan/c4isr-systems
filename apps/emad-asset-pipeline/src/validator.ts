import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface EmadValidationReport {
  schema: 'emad.model-validation.v1';
  importer: 'emad-static-gltf-v1';
  validatorVersion: string;
  units: 'metres';
  axes: 'right_handed_y_up_z_forward';
  fidelity: 'visual_only';
  vertices: number;
  triangles: number;
  primitives: number;
  nodes: number;
  instances: number;
  materials: Array<{ name: string; alphaMode: string; doubleSided: boolean }>;
  images: Array<{ width: number; height: number; mediaType: string; bytes: number }>;
  textureCount: number;
  decodedTexturePixels: number;
  bounds: {
    min: [number, number, number];
    max: [number, number, number];
  };
  warnings: string[];
}

type ValidatorFn = (raw: Buffer, media: string) => Promise<EmadValidationReport>;
let cachedValidator: ValidatorFn | null = null;

export function findRepoRoot(startDir?: string): string {
  let cur = startDir ?? dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    if (existsSync(resolve(cur, 'pnpm-workspace.yaml')) && existsSync(resolve(cur, 'apps/emad-asset-validator/validate.mjs'))) {
      return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
}

async function loadValidator(): Promise<ValidatorFn> {
  if (cachedValidator) return cachedValidator;
  const repoRoot = findRepoRoot();
  const scriptPath = resolve(repoRoot, 'apps/emad-asset-validator/validate.mjs');
  const mod = (await import(pathToFileURL(scriptPath).href)) as { validate: ValidatorFn };
  if (typeof mod.validate !== 'function') {
    throw new Error(`Validator module at ${scriptPath} does not export validate()`);
  }
  cachedValidator = mod.validate;
  return cachedValidator;
}

export async function validateStaticGltf(
  raw: Buffer | Uint8Array,
  media: 'model/gltf-binary' | 'model/gltf+json' = 'model/gltf-binary',
): Promise<EmadValidationReport> {
  const fn = await loadValidator();
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  return fn(buf, media);
}

export function sha256Hex(input: Buffer | Uint8Array | string): string {
  const hash = createHash('sha256');
  hash.update(input);
  return hash.digest('hex');
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',') + '}';
}
