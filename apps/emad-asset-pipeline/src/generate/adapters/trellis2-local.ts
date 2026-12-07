import { BaseModel3DAdapter } from '@tanstack/ai/adapters';
import type {
  Model3DGenerationOptions,
  Model3DJobResult,
  Model3DResult,
  Model3DStatusResult,
} from '@tanstack/ai';

export interface Trellis2LocalConfig {
  /** Base URL of the internal self-hosted TRELLIS / TRELLIS.2 HTTP queue (e.g. http://127.0.0.1:8890). */
  baseUrl: string;
  /** Model identifier (e.g. 'microsoft/TRELLIS-image-large' for 16 GB GPUs or 'microsoft/TRELLIS.2-4B' for 24 GB+). */
  model?: string;
  /** Optional internal bearer/API token for on-prem service authentication. */
  apiKey?: string;
  /** Pinned model weights digest or tag for provenance tracking. */
  weightsPin?: string;
  /** Default deterministic seed. */
  defaultSeed?: number;
  /** Optional custom fetch implementation for testing or custom TLS/proxy transport. */
  fetchFn?: typeof fetch;
}

export interface Trellis2ProviderOptions {
  seed?: number;
  textureSize?: number;
  meshSimplifyTarget?: number;
  weightsPin?: string;
}

/**
 * Private on-premise TanStack BaseModel3DAdapter targeting a local queued
 * Microsoft TRELLIS / TRELLIS.2 service on your own NVIDIA GPU.
 *
 * Keeps sensitive site/equipment reference imagery strictly inside the local network
 * while reusing the exact same TanStack generate3DModel / job-ledger contract.
 */
export class Trellis2LocalAdapter extends BaseModel3DAdapter<
  string,
  Trellis2ProviderOptions
> {
  readonly name = 'trellis2-local';
  private readonly endpointBase: string;
  private readonly weightsPin: string;
  private readonly defaultSeed: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: Trellis2LocalConfig) {
    const modelId = config.model ?? 'microsoft/TRELLIS-image-large';
    super(
      {
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
      },
      modelId,
    );
    this.endpointBase = config.baseUrl.replace(/\/+$/, '');
    this.weightsPin = config.weightsPin ?? `${modelId}@pinned`;
    this.defaultSeed = config.defaultSeed ?? 42;
    this.fetchImpl = config.fetchFn ?? globalThis.fetch;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.apiKey) h.Authorization = `Bearer ${this.config.apiKey}`;
    return h;
  }

  async create3DModelJob(
    options: Model3DGenerationOptions<Trellis2ProviderOptions>,
  ): Promise<Model3DJobResult> {
    const parts = typeof options.prompt === 'string'
      ? [{ type: 'text', content: options.prompt }]
      : options.prompt;

    const payload = {
      model: this.model,
      weightsPin: options.modelOptions?.weightsPin ?? this.weightsPin,
      seed: options.modelOptions?.seed ?? this.defaultSeed,
      textureSize: options.modelOptions?.textureSize ?? 1024,
      meshSimplifyTarget: options.modelOptions?.meshSimplifyTarget ?? 50000,
      prompt: parts,
    };

    const res = await this.fetchImpl(`${this.endpointBase}/v1/jobs`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(payload),
      signal: options.abortSignal,
    });
    if (!res.ok) {
      throw new Error(`TRELLIS.2 job submit failed (HTTP ${res.status}): ${await res.text()}`);
    }
    const doc = (await res.json()) as { jobId?: string };
    if (!doc.jobId) {
      throw new Error('TRELLIS.2 worker response missing jobId');
    }
    return { jobId: doc.jobId, model: this.model };
  }

  async get3DModelStatus(
    jobId: string,
    options?: { abortSignal?: AbortSignal },
  ): Promise<Model3DStatusResult> {
    const res = await this.fetchImpl(`${this.endpointBase}/v1/jobs/${encodeURIComponent(jobId)}`, {
      headers: this.headers(),
      signal: options?.abortSignal,
    });
    if (!res.ok) {
      throw new Error(`TRELLIS.2 status poll failed (HTTP ${res.status})`);
    }
    const doc = (await res.json()) as {
      status: 'pending' | 'processing' | 'completed' | 'failed';
      progress?: number;
      error?: string;
    };
    return {
      jobId,
      status: doc.status,
      progress: doc.progress,
      error: doc.error,
    };
  }

  async get3DModel(
    jobId: string,
    options?: { abortSignal?: AbortSignal },
  ): Promise<Model3DResult> {
    const res = await this.fetchImpl(`${this.endpointBase}/v1/jobs/${encodeURIComponent(jobId)}/result`, {
      headers: this.headers(),
      signal: options?.abortSignal,
    });
    if (!res.ok) {
      throw new Error(`TRELLIS.2 result fetch failed (HTTP ${res.status})`);
    }
    const doc = (await res.json()) as {
      url: string;
      format?: 'glb' | 'gltf' | 'obj' | 'fbx' | 'usdz' | 'stl';
      files?: Model3DResult['files'];
    };
    const resolveUrl = (u: string): string => (u.startsWith('/') ? `${this.endpointBase}${u}` : u);
    const resolvedUrl = resolveUrl(doc.url);
    const resolvedFiles = doc.files?.map((file) => ({
      ...file,
      url: resolveUrl(file.url),
    }));
    return {
      jobId,
      url: resolvedUrl,
      format: doc.format ?? 'glb',
      files: resolvedFiles ?? [
        {
          url: resolvedUrl,
          format: 'glb',
          role: 'pbr',
          contentType: 'model/gltf-binary',
        },
      ],
    };
  }

  async cancel3DModelJob(
    jobId: string,
    options?: { abortSignal?: AbortSignal },
  ): Promise<void> {
    const res = await this.fetchImpl(`${this.endpointBase}/v1/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      headers: this.headers(),
      signal: options?.abortSignal,
    });
    if (!res.ok && res.status !== 404 && res.status !== 409) {
      throw new Error(`TRELLIS.2 cancel failed (HTTP ${res.status})`);
    }
  }
}
