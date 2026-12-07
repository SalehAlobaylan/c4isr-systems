import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import {
  generate3DModel,
  get3DModelJobStatus,
  type AnyModel3DAdapter,
  type MediaPromptPart,
  type Model3DResult,
} from '@tanstack/ai';
import { MODELASSETS_MAX_BYTES, writeAssetBundle, type AssetAuthoringBundle } from '../bundle.js';
import { normalizeGlb, type NormalizeOptions } from '../normalize.js';
import { findRepoRoot, sha256Hex } from '../validator.js';
import { createFal3DAdapter, selectStaticGlbOutput } from './adapters/fal.js';
import { OfflineFixtureModel3DAdapter } from './adapters/offline-fixture.js';
import { Trellis2LocalAdapter } from './adapters/trellis2-local.js';
import { AssetJobLedger, computeRequestKey, type JobLedgerRecord } from './ledger.js';

export type AdapterKind = 'offline-fixture' | 'fal' | 'trellis2-local';

export interface GenerateAssetRequest {
  adapterKind: AdapterKind;
  model: string;
  assetSlug: string;
  displayName: string;
  task?: JobLedgerRecord['task'];
  promptText?: string;
  referenceImagePaths?: string[];
  baseMeshPath?: string;
  modelOptions?: Record<string, unknown>;
  normalizeOptions?: NormalizeOptions;
  licensePolicyKey: string;
  sourceVersion?: string;
  role?: string;
  outDir: string;
  ledgerDir: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
  forceNewAttempt?: boolean;
  trellis2BaseUrl?: string;
  offlineProceduralRole?: string;
  offlineFixturePath?: string;
  customAdapter?: AnyModel3DAdapter;
  fetchFn?: typeof fetch;
  abortSignal?: AbortSignal;
  repoRoot?: string;
}

export interface GenerateAssetOutcome {
  reusedCache: boolean;
  resumedExistingJob: boolean;
  record: JobLedgerRecord;
  bundleDir: string;
  bundlePath: string;
  modelPath: string;
  bundle: AssetAuthoringBundle;
}

function imageMimeFromExt(filePath: string): 'image/png' | 'image/jpeg' | 'image/webp' {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}

async function fetchOutputBytes(url: string, signal?: AbortSignal, fetchImpl: typeof fetch = globalThis.fetch): Promise<Buffer> {
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    if (comma < 0) throw new Error('Invalid data URI returned by 3D adapter');
    return Buffer.from(url.slice(comma + 1), 'base64');
  }
  if (url.startsWith('file://')) {
    return readFileSync(new URL(url));
  }
  const res = await fetchImpl(url, { signal });
  if (!res.ok) {
    throw new Error(`Failed to download provider 3D output (HTTP ${res.status})`);
  }
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

function buildPromptParts(
  promptText: string | undefined,
  referenceImagePaths: string[],
  baseMeshPath: string | undefined,
): { parts: MediaPromptPart[]; referenceSha256s: string[]; baseMeshSha256?: string } {
  const parts: MediaPromptPart[] = [];
  const referenceSha256s: string[] = [];
  let baseMeshSha256: string | undefined;

  if (promptText && promptText.trim()) {
    parts.push({ type: 'text', content: promptText.trim() });
  }
  for (const imgPath of referenceImagePaths) {
    const raw = readFileSync(imgPath);
    referenceSha256s.push(sha256Hex(raw));
    parts.push({
      type: 'image',
      source: {
        type: 'data',
        value: raw.toString('base64'),
        mimeType: imageMimeFromExt(imgPath),
      },
    });
  }
  if (baseMeshPath) {
    const raw = readFileSync(baseMeshPath);
    baseMeshSha256 = sha256Hex(raw);
    parts.push({
      type: 'model3d',
      source: {
        type: 'data',
        value: raw.toString('base64'),
        mimeType: 'model/gltf-binary',
      },
      metadata: { format: 'glb' },
    });
  }
  if (parts.length === 0) {
    parts.push({ type: 'text', content: 'static 3d simulation prop' });
  }
  return { parts, referenceSha256s, baseMeshSha256 };
}

export async function runAssetGenerationJob(req: GenerateAssetRequest): Promise<GenerateAssetOutcome> {
  const repoRoot = req.repoRoot ?? findRepoRoot();
  const ledger = new AssetJobLedger(req.ledgerDir);
  const { parts, referenceSha256s, baseMeshSha256 } = buildPromptParts(
    req.promptText,
    req.referenceImagePaths ?? [],
    req.baseMeshPath,
  );

  const inferredTask: JobLedgerRecord['task'] =
    req.task ??
    (baseMeshSha256
      ? 'retexture'
      : referenceSha256s.length > 1
        ? 'multi-view-to-3d'
        : referenceSha256s.length === 1
          ? 'image-to-3d'
          : 'text-to-3d');

  let adapter: AnyModel3DAdapter;
  let canonicalReferenceUrl: string;
  let resolvedModel = req.model;

  if (req.customAdapter) {
    adapter = req.customAdapter;
    canonicalReferenceUrl = 'https://emad.local/authoring/custom-adapter';
  } else if (req.adapterKind === 'fal') {
    const created = createFal3DAdapter(req.model);
    adapter = created.adapter;
    canonicalReferenceUrl = created.canonicalReferenceUrl;
    resolvedModel = created.resolvedModel;
  } else if (req.adapterKind === 'trellis2-local') {
    const baseUrl = req.trellis2BaseUrl ?? process.env.EMAD_TRELLIS2_URL ?? 'http://127.0.0.1:8890';
    const trellisModel = req.model && req.model !== 'emad/offline-fixture-3d' ? req.model : 'microsoft/TRELLIS-image-large';
    adapter = new Trellis2LocalAdapter({
      baseUrl,
      model: trellisModel,
      apiKey: process.env.EMAD_TRELLIS2_TOKEN,
    });
    canonicalReferenceUrl = 'https://github.com/microsoft/TRELLIS';
    resolvedModel = adapter.model;
  } else {
    adapter = new OfflineFixtureModel3DAdapter({
      fixturePath: req.offlineFixturePath,
      proceduralRole: req.offlineProceduralRole ?? req.role ?? req.assetSlug,
    });
    canonicalReferenceUrl = 'https://emad.local/authoring/offline-fixture';
    resolvedModel = adapter.model;
  }

  const requestKey = computeRequestKey({
    adapter: adapter.name,
    model: resolvedModel,
    task: inferredTask,
    promptText: req.promptText?.trim(),
    referenceSha256s,
    baseMeshSha256,
    modelOptions: req.modelOptions,
  });

  const plan = ledger.planAction(requestKey, { forceNewAttempt: req.forceNewAttempt });

  if (plan.action === 'reuse_cached') {
    const bundlePath = plan.record.bundlePath!;
    const bundleDir = resolve(bundlePath, '..');
    const bundle = JSON.parse(readFileSync(bundlePath, 'utf8')) as AssetAuthoringBundle;
    return {
      reusedCache: true,
      resumedExistingJob: false,
      record: plan.record,
      bundleDir,
      bundlePath,
      modelPath: resolve(bundleDir, bundle.modelFile),
      bundle,
    };
  }

  if (plan.action === 'reconcile_required') {
    throw new Error(
      `Job ${requestKey} is in stage ${plan.record.stage} without a persisted providerJobId (submission may have been interrupted). Reconcile on the provider dashboard or re-run with --force-new-attempt.`,
    );
  }

  let record: JobLedgerRecord;
  let resumedExistingJob = false;

  if (plan.action === 'resume_normalize') {
    record = plan.record;
    resumedExistingJob = true;
  } else {
    if (plan.action === 'resume_poll') {
      record = ledger.save({ ...plan.record, stage: 'POLLING' });
      resumedExistingJob = true;
    } else {
      const priorAttempts = ledger.get(requestKey)?.attempts ?? 0;
      record = ledger.save({
        schema: 'emad.asset-job.v1',
        requestKey,
        adapter: adapter.name,
        model: resolvedModel,
        task: inferredTask,
        assetSlug: req.assetSlug,
        displayName: req.displayName,
        stage: 'RESERVED',
        referenceSha256s,
        baseMeshSha256,
        attempts: priorAttempts + 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Submit via TanStack generate3DModel() in submit-only mode so providerJobId is persisted immediately
      try {
        const jobRes = await generate3DModel({
          adapter,
          prompt: parts,
          modelOptions: req.modelOptions,
          threadId: `emad-asset-${requestKey}`,
          abortSignal: req.abortSignal,
        });
        record = ledger.save({
          ...record,
          stage: 'SUBMITTED',
          providerJobId: jobRes.jobId,
        });
      } catch (err) {
        ledger.save({
          ...record,
          stage: 'FAILED',
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    }

    // Poll until completion using TanStack get3DModelJobStatus()
    const pollIntervalMs = req.pollIntervalMs ?? 500;
    const deadline = Date.now() + (req.timeoutMs ?? 10 * 60 * 1000);
    let finishedResult: Model3DResult | undefined;

    record = ledger.save({ ...record, stage: 'POLLING' });
    while (true) {
      if (req.abortSignal?.aborted) {
        if (record.providerJobId && typeof adapter.cancel3DModelJob === 'function') {
          ledger.save({ ...record, stage: 'CANCEL_REQUESTED' });
          try {
            await adapter.cancel3DModelJob(record.providerJobId);
          } catch {
            // Provider may refuse cancel once actively running; record accurately
          }
        }
        ledger.save({ ...record, stage: 'CANCELLED', error: 'Aborted by caller' });
        throw new Error(`3D generation job ${record.providerJobId ?? requestKey} cancelled`);
      }
      if (Date.now() > deadline) {
        if (record.providerJobId && typeof adapter.cancel3DModelJob === 'function') {
          try {
            await adapter.cancel3DModelJob(record.providerJobId);
          } catch {
            /* ignore remote cancel refusal */
          }
        }
        ledger.save({ ...record, stage: 'FAILED', error: 'Timed out waiting for provider job' });
        throw new Error(`3D generation job ${record.providerJobId ?? requestKey} timed out`);
      }

      const status = await get3DModelJobStatus({
        adapter,
        jobId: record.providerJobId!,
        abortSignal: req.abortSignal,
      });

      if (status.status === 'failed') {
        ledger.save({
          ...record,
          stage: 'FAILED',
          error: status.error ?? 'Provider job failed',
        });
        throw new Error(`Provider job ${record.providerJobId} failed: ${status.error ?? 'unknown error'}`);
      }
      if (status.status === 'completed' && status.result) {
        finishedResult = status.result;
        break;
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    // Promptly fetch expiring provider URL by static GLB role and save raw bytes locally
    const selected = selectStaticGlbOutput(finishedResult);
    const rawBytes = await fetchOutputBytes(selected.url, req.abortSignal, req.fetchFn);
    const rawSha256 = sha256Hex(rawBytes);
    const rawPath = resolve(ledger.rawDir, `${rawSha256}.glb`);
    if (!existsSync(rawPath)) {
      writeFileSync(rawPath, rawBytes);
    }
    record = ledger.save({
      ...record,
      stage: 'DOWNLOADED',
      rawAssetPath: rawPath,
      rawAssetSha256: rawSha256,
      rawAssetBytes: rawBytes.byteLength,
    });
  }

  // Normalize & validate through glTF Transform + apps/emad-asset-validator/validate.mjs
  const rawBytes = readFileSync(record.rawAssetPath!);
  const normalized = await normalizeGlb(rawBytes, req.normalizeOptions);
  record = ledger.save({
    ...record,
    stage: 'NORMALIZED',
    normalizedSha256: normalized.report.outputSha256,
  });

  const written = writeAssetBundle(normalized, {
    outDir: req.outDir,
    assetSlug: req.assetSlug,
    displayName: req.displayName,
    sourceVersion: req.sourceVersion ?? '1',
    role: req.role,
    licensePolicyKey: req.licensePolicyKey,
    sourceReference: canonicalReferenceUrl,
    generationLineage: {
      adapter: adapter.name,
      model: resolvedModel,
      requestKey,
      providerJobId: record.providerJobId,
      referenceSha256s,
      rawAssetPath: record.rawAssetPath,
      rawAssetSha256: record.rawAssetSha256,
      rawExceedsModelAssetsLimit: (record.rawAssetBytes ?? 0) > MODELASSETS_MAX_BYTES,
    },
    repoRoot,
  });

  record = ledger.save({
    ...record,
    stage: 'VALIDATED',
    bundlePath: written.bundlePath,
    normalizedSha256: normalized.report.outputSha256,
  });

  return {
    reusedCache: false,
    resumedExistingJob,
    record,
    bundleDir: written.bundleDir,
    bundlePath: written.bundlePath,
    modelPath: written.modelPath,
    bundle: written.bundle,
  };
}
