import { getSettingValue, persistSettingScalar } from './data'
import { FACE_JOIN_SIMILARITY } from './face-engine'

// --- User-tunable face clustering thresholds ---
// The clustering bars used to be hard-coded constants picked for a "merges
// slightly too eagerly" default; libraries differ, so the settings panel exposes
// them. Reads go through this module (never a module-level constant) so a change
// takes effect on the next analyzed video instead of the next process start.

export const FACE_THRESHOLD_MIN = 0.2
export const FACE_THRESHOLD_MAX = 0.9

export type FaceThresholdKey = 'joinSimilarity' | 'anchorJoinSimilarity' | 'reclusterSimilarity'

export const FACE_THRESHOLD_DEFAULTS: Record<FaceThresholdKey, number> = {
  joinSimilarity: FACE_JOIN_SIMILARITY,
  // Anchored (user-confirmed) clusters claim new detections above the generic
  // auto-join floor on purpose: a user-vouched identity may override a wrong
  // best match, and lower scores belong to the review workflows.
  anchorJoinSimilarity: 0.45,
  // Average linkage over whole clusters is more robust than one detection vs a
  // centroid, so the automatic merge bar can sit below the auto-join floor.
  reclusterSimilarity: 0.42,
}

const FACE_THRESHOLD_SETTINGS: Record<FaceThresholdKey, string> = {
  joinSimilarity: 'faceJoinSimilarity',
  anchorJoinSimilarity: 'faceAnchorJoinSimilarity',
  reclusterSimilarity: 'faceReclusterSimilarity',
}

export function clampFaceThreshold(value: unknown, fallback: number): number {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(FACE_THRESHOLD_MAX, Math.max(FACE_THRESHOLD_MIN, numeric))
}

function readThreshold(key: FaceThresholdKey): number {
  const fallback = FACE_THRESHOLD_DEFAULTS[key]
  return clampFaceThreshold(getSettingValue<number>(FACE_THRESHOLD_SETTINGS[key], fallback), fallback)
}

export function faceJoinSimilarity(): number {
  return readThreshold('joinSimilarity')
}

export function faceAnchorJoinSimilarity(): number {
  return readThreshold('anchorJoinSimilarity')
}

export function faceReclusterSimilarity(): number {
  return readThreshold('reclusterSimilarity')
}

export function faceThresholds(): Record<FaceThresholdKey, number> {
  return {
    joinSimilarity: faceJoinSimilarity(),
    anchorJoinSimilarity: faceAnchorJoinSimilarity(),
    reclusterSimilarity: faceReclusterSimilarity(),
  }
}

export function persistFaceThreshold(key: FaceThresholdKey, value: number): void {
  persistSettingScalar(FACE_THRESHOLD_SETTINGS[key], clampFaceThreshold(value, FACE_THRESHOLD_DEFAULTS[key]))
}

// --- Inference thread cap ---
// null means "auto": half the logical cores. The engine itself also honours
// VIDEOVAULT_FACE_THREADS; see faceInferenceThreads().
export const FACE_THREADS_MIN = 1
export const FACE_THREADS_MAX = 64
const FACE_THREADS_SETTING = 'faceThreads'

export function faceThreadsSetting(): number | null {
  const raw = getSettingValue<number | null>(FACE_THREADS_SETTING, null)
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < FACE_THREADS_MIN) return null
  return Math.min(FACE_THREADS_MAX, raw)
}

export function persistFaceThreads(threads: number | null): void {
  const clamped = threads === null || !Number.isFinite(threads)
    ? null
    : Math.min(FACE_THREADS_MAX, Math.max(FACE_THREADS_MIN, Math.floor(threads)))
  persistSettingScalar(FACE_THREADS_SETTING, clamped)
}
