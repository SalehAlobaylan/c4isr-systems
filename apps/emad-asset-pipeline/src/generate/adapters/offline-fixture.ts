import { readFileSync } from 'node:fs';
import { BaseModel3DAdapter } from '@tanstack/ai/adapters';
import type {
  Model3DGenerationOptions,
  Model3DJobResult,
  Model3DResult,
  Model3DStatusResult,
} from '@tanstack/ai';
import { PROCEDURAL_SIM_ASSETS } from '../../procedural-pack.js';

export interface OfflineFixtureConfig {
  /** Local GLB path or procedural role name (e.g. 'traffic_cone', 'municipal_barrier_clean'). */
  fixturePath?: string;
  proceduralRole?: string;
  /** Number of 'processing' polls before returning 'completed' (tests polling & cancellation). */
  pollsBeforeComplete?: number;
}

interface InternalJob {
  id: string;
  polls: number;
  cancelled: boolean;
  glbBase64: string;
}

/**
 * Deterministic zero-network TanStack BaseModel3DAdapter for CI tests,
 * resumable ledger verification, and offline developer walkthroughs.
 */
export class OfflineFixtureModel3DAdapter extends BaseModel3DAdapter<'emad/offline-fixture-3d'> {
  readonly name = 'offline-fixture';
  private readonly fixtureConfig: OfflineFixtureConfig;
  private readonly jobs = new Map<string, InternalJob>();
  submittedCount = 0;

  constructor(fixtureConfig: OfflineFixtureConfig = {}) {
    super({}, 'emad/offline-fixture-3d');
    this.fixtureConfig = fixtureConfig;
  }

  private async resolveFixtureBytes(): Promise<Buffer> {
    if (this.fixtureConfig.fixturePath) {
      return readFileSync(this.fixtureConfig.fixturePath);
    }
    const role = this.fixtureConfig.proceduralRole ?? 'municipal_barrier_clean';
    const spec = PROCEDURAL_SIM_ASSETS.find((a) => a.role === role) ?? PROCEDURAL_SIM_ASSETS[0];
    return spec.buildRawGlb();
  }

  async create3DModelJob(_options: Model3DGenerationOptions): Promise<Model3DJobResult> {
    this.submittedCount++;
    const jobId = `off3d_${this.submittedCount}_${this.generateId().slice(0, 8)}`;
    const bytes = await this.resolveFixtureBytes();
    this.jobs.set(jobId, {
      id: jobId,
      polls: 0,
      cancelled: false,
      glbBase64: bytes.toString('base64'),
    });
    return { jobId, model: this.model };
  }

  async get3DModelStatus(jobId: string): Promise<Model3DStatusResult> {
    const job = this.jobs.get(jobId);
    if (!job) {
      return { jobId, status: 'failed', error: `Unknown offline fixture job: ${jobId}` };
    }
    if (job.cancelled) {
      return { jobId, status: 'failed', error: 'Job cancelled by caller' };
    }
    job.polls++;
    const needed = this.fixtureConfig.pollsBeforeComplete ?? 1;
    if (job.polls < needed) {
      return {
        jobId,
        status: 'processing',
        progress: Math.min(95, Math.round((job.polls / needed) * 100)),
      };
    }
    return { jobId, status: 'completed', progress: 100 };
  }

  async get3DModel(jobId: string): Promise<Model3DResult> {
    const job = this.jobs.get(jobId);
    if (!job || job.cancelled) {
      throw new Error(`Offline fixture job ${jobId} is unavailable or cancelled`);
    }
    const url = `data:model/gltf-binary;base64,${job.glbBase64}`;
    return {
      jobId,
      url,
      format: 'glb',
      files: [
        {
          url,
          format: 'glb',
          role: 'pbr',
          contentType: 'model/gltf-binary',
        },
      ],
    };
  }

  async cancel3DModelJob(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job) job.cancelled = true;
  }
}
