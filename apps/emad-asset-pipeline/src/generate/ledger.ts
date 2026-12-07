import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalJson, sha256Hex } from '../validator.js';

export type JobStage =
  | 'RESERVED'
  | 'SUBMITTED'
  | 'POLLING'
  | 'DOWNLOADED'
  | 'NORMALIZED'
  | 'VALIDATED'
  | 'CANCEL_REQUESTED'
  | 'CANCELLED'
  | 'FAILED'
  | 'RECONCILE_REQUIRED';

export interface JobLedgerRecord {
  schema: 'emad.asset-job.v1';
  requestKey: string;
  adapter: string;
  model: string;
  task: 'image-to-3d' | 'multi-view-to-3d' | 'text-to-3d' | 'retexture';
  assetSlug: string;
  displayName: string;
  stage: JobStage;
  providerJobId?: string;
  referenceSha256s: string[];
  baseMeshSha256?: string;
  rawAssetPath?: string;
  rawAssetSha256?: string;
  rawAssetBytes?: number;
  bundlePath?: string;
  normalizedSha256?: string;
  error?: string;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

export interface RequestKeyInput {
  adapter: string;
  model: string;
  task: JobLedgerRecord['task'];
  promptText?: string;
  referenceSha256s: string[];
  baseMeshSha256?: string;
  modelOptions?: Record<string, unknown>;
}

export function computeRequestKey(input: RequestKeyInput): string {
  return sha256Hex(canonicalJson(input)).slice(0, 40);
}

export class AssetJobLedger {
  readonly baseDir: string;
  readonly jobsDir: string;
  readonly rawDir: string;
  readonly logPath: string;

  constructor(baseDir: string) {
    this.baseDir = resolve(baseDir);
    this.jobsDir = resolve(this.baseDir, 'jobs');
    this.rawDir = resolve(this.baseDir, 'raw');
    this.logPath = resolve(this.baseDir, 'jobs.jsonl');
    mkdirSync(this.jobsDir, { recursive: true });
    mkdirSync(this.rawDir, { recursive: true });
  }

  recordPath(requestKey: string): string {
    return resolve(this.jobsDir, `${requestKey}.json`);
  }

  get(requestKey: string): JobLedgerRecord | null {
    const p = this.recordPath(requestKey);
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, 'utf8')) as JobLedgerRecord;
  }

  save(record: JobLedgerRecord): JobLedgerRecord {
    const updated: JobLedgerRecord = {
      ...record,
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(this.recordPath(updated.requestKey), JSON.stringify(updated, null, 2) + '\n', 'utf8');
    appendFileSync(this.logPath, JSON.stringify(updated) + '\n', 'utf8');
    return updated;
  }

  /**
   * Idempotent pre-flight check preventing accidental duplicate provider charges.
   */
  planAction(
    requestKey: string,
    opts?: { forceNewAttempt?: boolean },
  ):
    | { action: 'submit_new' }
    | { action: 'resume_poll'; record: JobLedgerRecord }
    | { action: 'resume_normalize'; record: JobLedgerRecord }
    | { action: 'reuse_cached'; record: JobLedgerRecord }
    | { action: 'reconcile_required'; record: JobLedgerRecord } {
    const existing = this.get(requestKey);
    if (!existing) return { action: 'submit_new' };

    if (existing.stage === 'VALIDATED' && existing.bundlePath && existsSync(existing.bundlePath) && !opts?.forceNewAttempt) {
      return { action: 'reuse_cached', record: existing };
    }
    if ((existing.stage === 'DOWNLOADED' || existing.stage === 'NORMALIZED') && existing.rawAssetPath && existsSync(existing.rawAssetPath)) {
      return { action: 'resume_normalize', record: existing };
    }
    if ((existing.stage === 'SUBMITTED' || existing.stage === 'POLLING') && existing.providerJobId) {
      return { action: 'resume_poll', record: existing };
    }
    if ((existing.stage === 'RESERVED' || existing.stage === 'RECONCILE_REQUIRED') && !existing.providerJobId) {
      if (opts?.forceNewAttempt) return { action: 'submit_new' };
      return { action: 'reconcile_required', record: existing };
    }
    // FAILED or CANCELLED jobs may be retried cleanly
    return { action: 'submit_new' };
  }
}
