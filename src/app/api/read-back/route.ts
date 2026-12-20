import type { ReadBackResult } from "../../../domain/api";
import { checkReadBackVersion } from "../../../domain/caps";
import {
  poolFor, providerFor, readJson, RequestError, routeFailure, versionNumber, withDeadline, WORK_DEADLINE_MS,
} from "../../../server/route-support";
import { readBackModel } from "../../../server/sign-speak";

export const maxDuration = 300;

export async function POST(request: Request) {
  const pool = poolFor(request);
  let version: number | null = null;
  let model = readBackModel;
  let generationId: string | null = null;
  try {
    const { text, requestedVersion, currentVersion } = await readJson(request);
    version = versionNumber(requestedVersion);
    const cap = checkReadBackVersion(version ?? NaN, versionNumber(currentVersion) ?? NaN);
    if (version === null || !cap.ok) throw new RequestError(409, "version-mismatch", "skip");
    if (typeof text !== "string" || !text.trim()) throw new RequestError(400, "invalid-request", "skip");

    const provider = providerFor(request);
    const asset = await withDeadline(WORK_DEADLINE_MS, async (signal) => {
      const job = await provider.startGeneration(text, signal);
      generationId = job.id;
      model = job.model;
      return { generationId: job.id, ...await job.wait(signal) };
    });
    return Response.json({ ok: true, source: "live", pool, version, model, ...asset } satisfies ReadBackResult, { status: 200 });
  } catch (cause) {
    const { status, error } = routeFailure(cause);
    return Response.json({ ok: false, source: "live", pool, version, model, generationId, error } satisfies ReadBackResult, { status });
  }
}
