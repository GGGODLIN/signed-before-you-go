export type CapResult =
  | { ok: true }
  | { ok: false; reason: "invalid-duration" | "clip-too-long" | "invalid-clip-count" | "too-many-clips" | "version-mismatch" };

export const MAX_CLIP_SECONDS = 10;
export const MAX_RUN_CLIPS = 3;

export function checkClipDuration(seconds: number): CapResult {
  if (!Number.isFinite(seconds) || seconds <= 0) return { ok: false, reason: "invalid-duration" };
  if (seconds > MAX_CLIP_SECONDS) return { ok: false, reason: "clip-too-long" };
  return { ok: true };
}

// Count includes the clip the caller is about to admit.
export function checkClipCount(count: number): CapResult {
  if (!Number.isSafeInteger(count) || count < 1) return { ok: false, reason: "invalid-clip-count" };
  if (count > MAX_RUN_CLIPS) return { ok: false, reason: "too-many-clips" };
  return { ok: true };
}

export function checkReadBackVersion(requestedVersion: number, currentVersion: number): CapResult {
  if (!Number.isSafeInteger(currentVersion) || currentVersion < 1 || requestedVersion !== currentVersion) {
    return { ok: false, reason: "version-mismatch" };
  }
  return { ok: true };
}
