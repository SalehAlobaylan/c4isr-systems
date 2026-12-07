import { fal3DModel, type Fal3DModel } from '@tanstack/ai-fal';
import type { AnyModel3DAdapter, Model3DFile, Model3DResult } from '@tanstack/ai';

export const FAL_3D_PRESETS: Record<string, { endpoint: string; canonicalReferenceUrl: string }> = {
  'meshy-v7.1': {
    endpoint: 'fal-ai/meshy/v6/image-to-3d',
    canonicalReferenceUrl: 'https://fal.ai/models/meshy/v7.1/image-to-3d',
  },
  'hunyuan3d-v3.1-pro': {
    endpoint: 'fal-ai/hunyuan3d-v3/image-to-3d',
    canonicalReferenceUrl: 'https://fal.ai/models/fal-ai/hunyuan-3d/v3.1/pro/image-to-3d',
  },
  'hunyuan3d-retexture': {
    endpoint: 'fal-ai/hunyuan3d-v3/retexture',
    canonicalReferenceUrl: 'https://fal.ai/models/fal-ai/hunyuan3d-v3/retexture',
  },
};

export function createFal3DAdapter(
  modelOrPreset: string,
  apiKey = process.env.FAL_KEY,
): { adapter: AnyModel3DAdapter; canonicalReferenceUrl: string; resolvedModel: string } {
  if (!apiKey || !apiKey.trim()) {
    throw new Error(
      'FAL_KEY environment variable is required to submit cloud jobs via @tanstack/ai-fal. Use --adapter offline-fixture or --adapter trellis2-local for offline/on-prem authoring.',
    );
  }
  const preset = FAL_3D_PRESETS[modelOrPreset];
  const resolvedModel = preset ? preset.endpoint : modelOrPreset;
  const canonicalReferenceUrl = preset
    ? preset.canonicalReferenceUrl
    : `https://fal.ai/models/${resolvedModel.replace(/^\/+/, '')}`;

  const adapter = fal3DModel(resolvedModel as Fal3DModel, { apiKey: apiKey.trim() });
  return { adapter, canonicalReferenceUrl, resolvedModel };
}

/**
 * Selects the best static GLB output file by role and format, avoiding rigged/animation variants.
 */
export function selectStaticGlbOutput(result: Model3DResult): { url: string; role: string; format: string } {
  const files: Model3DFile[] = result.files ?? [];
  const glbFiles = files.filter(
    (f) =>
      (f.format === 'glb' || f.contentType === 'model/gltf-binary' || /\.glb(\?|$)/i.test(f.url)) &&
      f.role !== 'rigged' &&
      f.role !== 'animation',
  );
  const preferredOrder = ['pbr', 'base'];
  for (const role of preferredOrder) {
    const match = glbFiles.find((f) => f.role === role);
    if (match) return { url: match.url, role: match.role ?? role, format: 'glb' };
  }
  if (glbFiles.length > 0) {
    return { url: glbFiles[0].url, role: glbFiles[0].role ?? 'primary', format: 'glb' };
  }
  if (result.format === 'glb' || result.format === 'gltf') {
    return { url: result.url, role: 'primary', format: result.format };
  }
  throw new Error(
    `Provider returned unsupported 3D format "${result.format}" with no static GLB entry in files[]`,
  );
}
