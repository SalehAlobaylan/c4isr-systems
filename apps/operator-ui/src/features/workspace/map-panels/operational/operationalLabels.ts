import type { AISWatchbox, OperationalSolutionRun, RoadVerdictRecord } from '../operationalClient'

export type OpsTone = 'critical' | 'high' | 'caution' | 'positive' | 'info' | 'neutral'

export interface PresentedLabel {
  label: string
  shortLabel?: string
  tone: OpsTone
}

function titleCaseSnake(raw: string): string {
  return raw
    .replaceAll('_', ' ')
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
}

export function presentDataOrigin(origin: OperationalSolutionRun['dataOrigin'] | string): PresentedLabel {
  switch (origin) {
    case 'live_postgis':
      return { label: 'Live PostGIS', shortLabel: 'Live', tone: 'positive' }
    case 'hybrid_postgis_fixture':
      return { label: 'Hybrid PostGIS', shortLabel: 'Hybrid', tone: 'info' }
    case 'pinned_qualification_fixture':
      return { label: 'Qualification Fixture', shortLabel: 'Fixture', tone: 'caution' }
    default:
      return { label: titleCaseSnake(String(origin || 'unknown')), tone: 'neutral' }
  }
}

export function presentAlertSeverity(severity: string): PresentedLabel {
  const norm = severity.toUpperCase()
  if (norm === 'CRITICAL') return { label: 'Critical', tone: 'critical' }
  if (norm === 'HIGH') return { label: 'High', tone: 'high' }
  if (norm === 'MEDIUM' || norm === 'WARNING') return { label: 'Medium', tone: 'caution' }
  if (norm === 'LOW' || norm === 'INFO') return { label: 'Info', tone: 'info' }
  return { label: titleCaseSnake(severity), tone: 'neutral' }
}

export function presentAlertState(state: string): PresentedLabel {
  const norm = state.toUpperCase()
  if (norm === 'ACTIVE') return { label: 'Active', tone: 'critical' }
  if (norm === 'ACKNOWLEDGED') return { label: 'Acknowledged', tone: 'caution' }
  if (norm === 'RESOLVED') return { label: 'Resolved', tone: 'positive' }
  return { label: titleCaseSnake(state), tone: 'neutral' }
}

export function presentRoadStatus(status: string): PresentedLabel {
  switch (status) {
    case 'high_confidence_obstructed':
      return { label: 'Obstructed · High Conf.', shortLabel: 'Obstructed', tone: 'critical' }
    case 'likely_obstructed':
      return { label: 'Likely Obstructed', shortLabel: 'Likely Blocked', tone: 'high' }
    case 'likely_passable_elevated_bridge':
      return { label: 'Elevated Bridge · Passable', shortLabel: 'Bridge Passable', tone: 'positive' }
    case 'passable':
    case 'clear':
      return { label: 'Passable', tone: 'positive' }
    case 'unverified_conflict':
      return { label: 'Conflicting Signals', tone: 'caution' }
    default:
      return { label: titleCaseSnake(status), tone: 'neutral' }
  }
}

export function presentFieldVerdict(verdict: RoadVerdictRecord['verdict'] | string): PresentedLabel {
  switch (verdict) {
    case 'confirmed_closed':
      return { label: 'Confirmed Closed', shortLabel: 'Closed', tone: 'critical' }
    case 'under_inspection':
      return { label: 'Under Inspection', shortLabel: 'Inspecting', tone: 'caution' }
    case 'cleared_reopened':
      return { label: 'Cleared & Reopened', shortLabel: 'Cleared', tone: 'positive' }
    case 'pending_field_inspection':
      return { label: 'Pending Field Check', shortLabel: 'Pending', tone: 'neutral' }
    default:
      return { label: titleCaseSnake(verdict), tone: 'neutral' }
  }
}

export function presentRecoveryStage(stage: string): PresentedLabel {
  switch (stage) {
    case 'immediate_stabilization':
      return { label: 'Stabilization', tone: 'critical' }
    case 'functional_recovery':
      return { label: 'Functional Recovery', tone: 'caution' }
    case 'reoccupancy':
    case 'restored':
      return { label: 'Restored', tone: 'positive' }
    default:
      return { label: titleCaseSnake(stage), tone: 'info' }
  }
}

export function presentMaritimeClass(classification: string): PresentedLabel {
  switch (classification) {
    case 'dark_vessel_candidate':
      return { label: 'Dark Vessel Candidate', tone: 'high' }
    case 'ais_unobserved_at_pass':
      return { label: 'AIS Unobserved at Pass', tone: 'caution' }
    case 'persistent_offshore_rig':
      return { label: 'Persistent Rig', tone: 'neutral' }
    default:
      return { label: titleCaseSnake(classification), tone: 'high' }
  }
}

export function presentWatchboxMode(mode: AISWatchbox['mode']): PresentedLabel {
  if (mode === 'swath_burst_raw') {
    return { label: 'Swath Burst (Tier 2)', shortLabel: 'Burst', tone: 'info' }
  }
  return { label: 'Keyframe 60s (Tier 1)', shortLabel: '60s', tone: 'neutral' }
}

export function presentCoverageState(state: string): PresentedLabel {
  switch (state) {
    case 'complete':
      return { label: 'Complete', tone: 'positive' }
    case 'partial':
      return { label: 'Partial', tone: 'caution' }
    case 'absent':
      return { label: 'Gap / Absent', tone: 'critical' }
    default:
      return { label: titleCaseSnake(state), tone: 'neutral' }
  }
}

export function presentOilRejection(reason: string): string {
  switch (reason) {
    case 'wind_outside_3_to_10_mps_sar_validity_window':
      return 'Wind outside 3–10 m/s SAR validity gate'
    case 'rejected_algal_bloom_fai':
      return 'Rejected as optical algal bloom (FAI ≥ 0.02)'
    default:
      return titleCaseSnake(reason)
  }
}

export function presentDesertVerdict(verdict: string): PresentedLabel {
  switch (verdict) {
    case 'impassable_washout':
    case 'impassable':
      return { label: 'Impassable Washout', tone: 'critical' }
    case 'passable_4x4_caution':
    case 'caution_4x4':
      return { label: '4×4 Caution', tone: 'caution' }
    case 'passable':
    case 'clear':
      return { label: 'Passable', tone: 'positive' }
    default:
      return { label: titleCaseSnake(verdict), tone: 'neutral' }
  }
}

export function presentWaterPoolStatus(status: string): PresentedLabel {
  switch (status) {
    case 'wet_verified':
      return { label: 'Verified Water', tone: 'info' }
    case 'recently_burned_scrub':
      return { label: 'Burned Scrub (Not Water)', tone: 'caution' }
    case 'dry':
      return { label: 'Dry Basin', tone: 'neutral' }
    default:
      return { label: titleCaseSnake(status), tone: 'neutral' }
  }
}

export function presentGnssClass(classification: string): PresentedLabel {
  switch (classification) {
    case 'confirmed_multi_domain':
      return { label: 'Confirmed Multi-Domain', tone: 'critical' }
    case 'single_domain_air_anomaly':
      return { label: 'Air-Only Anomaly', tone: 'caution' }
    case 'single_domain_sea_anomaly':
      return { label: 'Sea-Only Anomaly', tone: 'caution' }
    default:
      return { label: titleCaseSnake(classification), tone: 'info' }
  }
}

export function presentPlaybookName(raw: string): string {
  const known: Record<string, string> = {
    flood_road_underpass_sar_cue: 'Flood Underpass SAR Re-Tasking',
    dark_sts_ais_swath_burst: 'Dark STS Swath-Burst AIS Capture',
    desal_intake_slick_confirm: 'Desalination Intake Slick Confirmation',
  }
  return known[raw] ?? titleCaseSnake(raw)
}
