#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runBakeoffBenchmark } from './benchmark.js';
import { writeAssetBundle } from './bundle.js';
import { runAssetGenerationJob, type AdapterKind } from './generate/runner.js';
import { normalizeGlb } from './normalize.js';
import { renderOrientationContactSheet, verifyCatalogOrientationInvariants } from './orientation.js';
import type { AssetProfileId, ForwardAxis, PivotMode, UpAxis } from './profiles.js';
import { syncSimAssetCatalog } from './sim-catalog.js';
import { findRepoRoot, validateStaticGltf } from './validator.js';

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | string[] | boolean>; positionals: string[] } {
  const [cmd = 'help', ...rest] = argv;
  const flags: Record<string, string | string[] | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        const prev = flags[key];
        if (Array.isArray(prev)) prev.push(next);
        else if (typeof prev === 'string') flags[key] = [prev, next];
        else flags[key] = next;
        i++;
      }
    } else {
      positionals.push(token);
    }
  }
  return { cmd, flags, positionals };
}

function strFlag(flags: Record<string, string | string[] | boolean>, key: string): string | undefined {
  const v = flags[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v[0];
  return undefined;
}

function listFlag(flags: Record<string, string | string[] | boolean>, key: string): string[] {
  const v = flags[key];
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v;
  return [];
}

function numFlag(flags: Record<string, string | string[] | boolean>, key: string): number | undefined {
  const s = strFlag(flags, key);
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new Error(`Flag --${key} must be a finite number`);
  return n;
}

async function main(): Promise<void> {
  const { cmd, flags, positionals } = parseArgs(process.argv.slice(2));
  const repoRoot = findRepoRoot();

  if (cmd === 'normalize') {
    const inputPath = strFlag(flags, 'input') ?? positionals[0];
    if (!inputPath) throw new Error('normalize requires --input <path-to-glb-or-gltf>');
    const outDir = resolve(repoRoot, strFlag(flags, 'out') ?? 'private/asset-authoring/bundles');
    const slug = strFlag(flags, 'slug') ?? 'asset';
    const name = strFlag(flags, 'name') ?? slug;
    const profile = (strFlag(flags, 'profile') ?? 'sim-prop-lod0') as AssetProfileId;
    const pivot = strFlag(flags, 'pivot') as PivotMode | undefined;
    const forwardAxis = strFlag(flags, 'forward') as ForwardAxis | undefined;
    const upAxis = strFlag(flags, 'up') as UpAxis | undefined;
    const decalPngPath = strFlag(flags, 'decal-png');

    const rawBytes = readFileSync(resolve(inputPath));
    const normalized = await normalizeGlb(rawBytes, {
      profile,
      pivot,
      forwardAxis,
      upAxis,
      scaleFactor: numFlag(flags, 'scale'),
      referenceDimensions: {
        heightM: numFlag(flags, 'reference-height-m'),
        lengthM: numFlag(flags, 'reference-length-m'),
        widthM: numFlag(flags, 'reference-width-m'),
      },
      forcePngTextures: Boolean(flags['force-png']),
      allowValidatorWarnings: Boolean(flags['allow-warnings']),
      decalTexture: decalPngPath
        ? {
            materialName: strFlag(flags, 'decal-material') ?? '*',
            pngBytes: readFileSync(resolve(decalPngPath)),
          }
        : undefined,
    });

    const written = writeAssetBundle(normalized, {
      outDir,
      assetSlug: slug,
      displayName: name,
      role: strFlag(flags, 'role'),
      sourceVersion: strFlag(flags, 'source-version') ?? '1',
      licensePolicyKey: strFlag(flags, 'license') ?? 'emad-project-owned',
      sourceReference: strFlag(flags, 'source-ref') ?? 'https://emad.local/authoring/local-normalize',
      extraProvenance: strFlag(flags, 'note'),
      repoRoot,
    });

    process.stdout.write(JSON.stringify({ ok: true, bundlePath: written.bundlePath, modelPath: written.modelPath, report: normalized.report }, null, 2) + '\n');
    return;
  }

  if (cmd === 'generate') {
    const adapterKind = (strFlag(flags, 'adapter') ?? 'offline-fixture') as AdapterKind;
    const model =
      strFlag(flags, 'model') ??
      (adapterKind === 'fal'
        ? 'hunyuan3d-v3.1-pro'
        : adapterKind === 'trellis2-local'
          ? 'microsoft/TRELLIS-image-large'
          : 'emad/offline-fixture-3d');
    const slug = strFlag(flags, 'slug') ?? 'generated-prop';
    const name = strFlag(flags, 'name') ?? slug;
    const outDir = resolve(repoRoot, strFlag(flags, 'out') ?? 'private/asset-authoring/bundles');
    const ledgerDir = resolve(repoRoot, strFlag(flags, 'ledger-dir') ?? 'private/asset-authoring');
    const profile = (strFlag(flags, 'profile') ?? 'sim-prop-lod0') as AssetProfileId;

    const outcome = await runAssetGenerationJob({
      adapterKind,
      model,
      assetSlug: slug,
      displayName: name,
      role: strFlag(flags, 'role'),
      promptText: strFlag(flags, 'prompt'),
      referenceImagePaths: listFlag(flags, 'ref-image').map((p) => resolve(p)),
      baseMeshPath: strFlag(flags, 'base-mesh') ? resolve(strFlag(flags, 'base-mesh')!) : undefined,
      licensePolicyKey:
        strFlag(flags, 'license') ??
        (adapterKind === 'fal'
          ? 'fal-meshy-commercial'
          : adapterKind === 'trellis2-local'
            ? 'trellis2-local-internal'
            : 'emad-project-owned'),
      outDir,
      ledgerDir,
      forceNewAttempt: Boolean(flags['force-new-attempt']),
      trellis2BaseUrl: strFlag(flags, 'trellis2-url'),
      offlineProceduralRole: strFlag(flags, 'offline-role'),
      normalizeOptions: {
        profile,
        pivot: strFlag(flags, 'pivot') as PivotMode | undefined,
        referenceDimensions: {
          heightM: numFlag(flags, 'reference-height-m'),
          lengthM: numFlag(flags, 'reference-length-m'),
          widthM: numFlag(flags, 'reference-width-m'),
        },
      },
      repoRoot,
    });
    process.stdout.write(JSON.stringify({ ok: true, ...outcome }, null, 2) + '\n');
    return;
  }

  if (cmd === 'sync-sim-pack') {
    const outDir = strFlag(flags, 'out') ?? 'models/sim_assets';
    const useLocalEmadSources = Boolean(flags['include-local-emad']);
    const result = await syncSimAssetCatalog({ repoRoot, outDir, useLocalEmadSources });
    const count = Object.keys(result.manifest.assets).length;
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          manifestPath: result.manifestPath,
          assetCount: count,
          roles: Object.keys(result.manifest.assets),
        },
        null,
        2,
      ) + '\n',
    );
    return;
  }

  if (cmd === 'benchmark') {
    const outDir = strFlag(flags, 'out') ?? 'tmp/asset-bakeoff';
    const adapterKind = (strFlag(flags, 'adapter') ?? 'offline-fixture') as AdapterKind;
    const res = await runBakeoffBenchmark({
      outDir,
      adapterKind,
      model: strFlag(flags, 'model'),
      licensePolicyKey: strFlag(flags, 'license'),
      repoRoot,
    });
    process.stdout.write(JSON.stringify({ ok: true, ...res }, null, 2) + '\n');
    return;
  }

  if (cmd === 'inspect') {
    const inputPath = positionals[0] ?? strFlag(flags, 'input');
    if (!inputPath) throw new Error('inspect requires a .glb or .gltf file path');
    const raw = readFileSync(resolve(inputPath));
    const media = inputPath.toLowerCase().endsWith('.gltf') ? 'model/gltf+json' : 'model/gltf-binary';
    const report = await validateStaticGltf(raw, media);
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }

  if (cmd === 'preview-orientations') {
    const catalogDir = resolve(repoRoot, strFlag(flags, 'catalog') ?? 'models/sim_assets');
    const outPngPath = resolve(repoRoot, strFlag(flags, 'out') ?? 'tmp/asset-orientations.png');
    const rolesRaw = strFlag(flags, 'roles');
    const roles = rolesRaw
      ? rolesRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const all = Boolean(flags['all']);
    const runCheck = Boolean(flags['check']);

    const rendered = await renderOrientationContactSheet({
      catalogDir,
      outPngPath,
      roles,
      all,
    });
    const invariantCheck = runCheck
      ? rendered.check
      : verifyCatalogOrientationInvariants(resolve(catalogDir, 'manifest.json'));
    process.stdout.write(
      JSON.stringify(
        {
          ok: runCheck ? invariantCheck.ok : true,
          outPngPath: rendered.outPngPath,
          rolesRendered: rendered.rolesRendered,
          checked: invariantCheck.checked,
          failures: invariantCheck.failures,
        },
        null,
        2,
      ) + '\n',
    );
    if (runCheck && !invariantCheck.ok) {
      process.exitCode = 1;
    }
    return;
  }

  process.stdout.write(
    [
      'EMAD 3D Asset Authoring & Normalization Pipeline',
      '',
      'Commands:',
      '  normalize            --input <file> --slug <slug> --name <name> [--profile sim-tactical-lod1|sim-prop-lod0|inspection-hero]',
      '  generate             --adapter offline-fixture|fal|trellis2-local --slug <slug> --name <name> [--ref-image <img.png>]',
      '  sync-sim-pack        [--out models/sim_assets] [--include-local-emad]',
      '  preview-orientations [--catalog models/sim_assets] [--out tmp/asset-orientations.png] [--roles r1,r2] [--all] [--check]',
      '  benchmark            [--adapter offline-fixture|fal|trellis2-local] [--out tmp/asset-bakeoff]',
      '  inspect              <file.glb>',
      '',
    ].join('\n'),
  );
}

main().catch((err) => {
  process.stderr.write(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) + '\n');
  process.exitCode = 1;
});
