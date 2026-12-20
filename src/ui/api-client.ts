import type { ReadBackResult, RecogniseResult, SampleId } from "../domain/api";
import type { Outcome } from "./state";

// The passcode only ever rides on this site's own /api requests.
async function post<Result>(path: string, body: object | FormData, passcode: string): Promise<Outcome<Result>> {
  const headers = new Headers(body instanceof FormData ? undefined : { "content-type": "application/json" });
  try {
    if (passcode.trim()) headers.set("x-judge-passcode", passcode.trim());
  } catch {
    // A passcode the browser cannot put in a header is still a public-pool request.
  }
  let response: Response;
  try {
    response = await fetch(path, {
      method: "POST",
      headers,
      body: body instanceof FormData ? body : JSON.stringify(body),
      cache: "no-store",
    });
  } catch {
    return { kind: "unreachable", status: null };
  }
  const result: unknown = await response.json().catch(() => null);
  const record = result !== null && typeof result === "object" ? result as Record<string, unknown> : null;
  // A platform error page (for example a 504 or 413 from the host) is not one of our route replies.
  if (record?.source !== "live" || typeof record.ok !== "boolean") return { kind: "unreachable", status: response.status };
  return { kind: "result", result: record as Result };
}

export function recogniseSample(sampleId: SampleId, version: number, clipCount: number, passcode: string): Promise<Outcome<RecogniseResult>> {
  return post("/api/recognise", { sampleId, clipCount, version }, passcode);
}

export type RecordedClip = { blob: Blob; mimeType: string; durationSeconds: number };

export function recogniseRecording(
  clip: RecordedClip, version: number, clipCount: number, passcode: string,
): Promise<Outcome<RecogniseResult>> {
  const form = new FormData();
  const extension = clip.mimeType.startsWith("video/mp4") ? "mp4" : "webm";
  form.append("clip", new File([clip.blob], `clip.${extension}`, { type: clip.mimeType }));
  form.append("durationSeconds", String(clip.durationSeconds));
  form.append("clipCount", String(clipCount));
  form.append("version", String(version));
  return post("/api/recognise", form, passcode);
}

export function requestReadBack(text: string, version: number, passcode: string): Promise<Outcome<ReadBackResult>> {
  return post("/api/read-back", { text, requestedVersion: version, currentVersion: version }, passcode);
}
