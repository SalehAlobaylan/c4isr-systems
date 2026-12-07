export type AssetProfileId = 'sim-tactical-lod1' | 'sim-prop-lod0' | 'inspection-hero';

export type PivotMode = 'ground' | 'center' | 'preserve';
export type ForwardAxis = '+z' | '-z' | '+x' | '-x';
export type UpAxis = '+y' | '+z';

export interface AssetProfile {
  id: AssetProfileId;
  description: string;
  maxTriangles: number;
  maxVertices: number;
  maxTextureSize: number;
  maxDecodedPixels: number;
  maxBytes: number;
  defaultPivot: PivotMode;
  simplifyError: number;
}

export const ASSET_PROFILES: Record<AssetProfileId, AssetProfile> = {
  'sim-tactical-lod1': {
    id: 'sim-tactical-lod1',
    description:
      'Lightweight tactical units (threats, interceptors, SAM/SHORAD batteries, radars, EO/IR turrets, airliners, vessels) for 60 FPS multi-unit 3D workbenches.',
    maxTriangles: 5_000,
    maxVertices: 15_000,
    maxTextureSize: 1024,
    maxDecodedPixels: 2_097_152, // 2 MP
    maxBytes: 1_572_864, // 1.5 MiB
    defaultPivot: 'ground',
    simplifyError: 0.01,
  },
  'sim-prop-lod0': {
    id: 'sim-prop-lod0',
    description:
      'Authored Simulation Studio and ground-consequence replay props (municipal road barriers, traffic cones, debris markers, service vehicles).',
    maxTriangles: 15_000,
    maxVertices: 45_000,
    maxTextureSize: 2048,
    maxDecodedPixels: 4_194_304, // 4 MP
    maxBytes: 4_194_304, // 4.0 MiB
    defaultPivot: 'ground',
    simplifyError: 0.005,
  },
  'inspection-hero': {
    id: 'inspection-hero',
    description:
      'Close-range inspection hero structures (two-entrance buildings, damaged/repaired facade comparisons, BlenderProc synthetic renders).',
    maxTriangles: 75_000,
    maxVertices: 150_000,
    maxTextureSize: 2048,
    maxDecodedPixels: 8_388_608, // 8 MP
    maxBytes: 12_582_912, // 12.0 MiB
    defaultPivot: 'ground',
    simplifyError: 0.005,
  },
};

export interface ReferenceDimensions {
  widthM?: number; // X axis
  heightM?: number; // Y axis
  lengthM?: number; // Z axis (forward)
  maxRelativeError?: number; // default 0.05 (5%)
}

export interface DimensionalCheckResult {
  measuredWidthM: number;
  measuredHeightM: number;
  measuredLengthM: number;
  maxErrorPct: number;
  withinTolerance: boolean;
  checks: Array<{
    axis: 'width_x' | 'height_y' | 'length_z';
    expectedM: number;
    measuredM: number;
    relativeErrorPct: number;
  }>;
}

export function getProfile(id: string): AssetProfile {
  if (id in ASSET_PROFILES) {
    return ASSET_PROFILES[id as AssetProfileId];
  }
  throw new Error(
    `Unknown asset profile "${id}". Supported profiles: ${Object.keys(ASSET_PROFILES).join(', ')}`,
  );
}

export function evaluateDimensionalTolerance(
  bounds: { min: [number, number, number]; max: [number, number, number] },
  reference?: ReferenceDimensions,
): DimensionalCheckResult {
  const measuredWidthM = Math.max(0, bounds.max[0] - bounds.min[0]);
  const measuredHeightM = Math.max(0, bounds.max[1] - bounds.min[1]);
  const measuredLengthM = Math.max(0, bounds.max[2] - bounds.min[2]);
  const tol = reference?.maxRelativeError ?? 0.05;
  const checks: DimensionalCheckResult['checks'] = [];

  const addCheck = (
    axis: 'width_x' | 'height_y' | 'length_z',
    expectedM: number | undefined,
    measuredM: number,
  ) => {
    if (expectedM === undefined || !(expectedM > 0)) return;
    const rel = Math.abs(measuredM - expectedM) / expectedM;
    checks.push({
      axis,
      expectedM,
      measuredM: Number(measuredM.toFixed(4)),
      relativeErrorPct: Number((rel * 100).toFixed(2)),
    });
  };

  addCheck('width_x', reference?.widthM, measuredWidthM);
  addCheck('height_y', reference?.heightM, measuredHeightM);
  addCheck('length_z', reference?.lengthM, measuredLengthM);

  const maxErrorPct = checks.reduce((acc, c) => Math.max(acc, c.relativeErrorPct), 0);
  const withinTolerance = checks.every((c) => c.relativeErrorPct <= tol * 100 + 1e-6);

  return {
    measuredWidthM: Number(measuredWidthM.toFixed(4)),
    measuredHeightM: Number(measuredHeightM.toFixed(4)),
    measuredLengthM: Number(measuredLengthM.toFixed(4)),
    maxErrorPct,
    withinTolerance,
    checks,
  };
}
