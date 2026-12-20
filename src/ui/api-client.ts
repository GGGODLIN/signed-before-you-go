import type { ReadBackResult, RecogniseResult, SampleId } from "../domain/api";
import type { Outcome } from "./state";

async function post<Result>(path: string, body: object): Promise<Outcome<Result>> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
  } catch {
    return { kind: "unreachable", status: null };
  }
  const result: unknown = await response.json().catch(() => null);
  const record = result !== null && typeof result === "object" ? result as Record<string, unknown> : null;
  // A platform error page (for example a 504 from the host) is not one of our route replies.
  if (record?.source !== "live" || typeof record.ok !== "boolean") return { kind: "unreachable", status: response.status };
  return { kind: "result", result: record as Result };
}

export function recogniseSample(sampleId: SampleId, version: number, clipCount: number): Promise<Outcome<RecogniseResult>> {
  return post("/api/recognise", { sampleId, clipCount, version });
}

export function requestReadBack(text: string, version: number): Promise<Outcome<ReadBackResult>> {
  return post("/api/read-back", { text, requestedVersion: version, currentVersion: version });
}
