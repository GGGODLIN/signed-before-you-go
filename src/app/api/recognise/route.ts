import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sampleIds, type Cleanup, type LiveDraft, type RecogniseResult, type SampleId } from "../../../domain/api";
import { checkClipCount, checkClipDuration } from "../../../domain/caps";
import { compareDrafts, isUsableDraft, type Model, type ModelDraft } from "../../../domain/drafts";
import {
  CLEANUP_DEADLINE_MS, poolFor, providerFor, readJson, RequestError, routeFailure,
  upstreamDetails, versionNumber, withDeadline, WORK_DEADLINE_MS,
} from "../../../server/route-support";
import { recognitionModels, type Provider } from "../../../server/sign-speak";

export const maxDuration = 300;

const roles = ["glance", "gaze"] as const;
// Leave room for multipart fields and framing under the 4.5 MB deployment limit.
const MAX_CLIP_BYTES = 4_000_000;

type RecognitionInput = { version: number } & ({ clip: File } | { sampleId: SampleId });

function checkCount(value: unknown) {
  const count = checkClipCount(typeof value === "number" ? value : NaN);
  if (!count.ok) throw new RequestError(400, count.reason, "skip");
}

function requireVersion(value: unknown): number {
  const version = versionNumber(value);
  if (version === null) throw new RequestError(400, "invalid-request", "skip");
  return version;
}

async function readInput(request: Request): Promise<RecognitionInput> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "multipart/form-data") {
    const body = await readJson(request);
    const sampleId = sampleIds.find((id) => id === body.sampleId);
    if (!sampleId) throw new RequestError(400, "invalid-sample", "try-sample");
    checkCount(body.clipCount);
    return { sampleId, version: requireVersion(body.version) };
  }

  const form = await request.formData().catch(() => null);
  const clips = form?.getAll("clip");
  const clip = clips?.[0];
  if (!form || clips?.length !== 1 || !(clip instanceof File) || clip.size === 0) {
    throw new RequestError(400, "invalid-request", "record-again");
  }
  const mime = clip.type.split(";", 1)[0].trim().toLowerCase();
  if (mime !== "video/webm" && mime !== "video/mp4") {
    throw new RequestError(422, "unsupported-media", "record-again");
  }
  if (clip.size > MAX_CLIP_BYTES) throw new RequestError(413, "clip-too-large", "record-again");
  const duration = checkClipDuration(formNumber(form.get("durationSeconds")));
  if (!duration.ok) throw new RequestError(400, duration.reason, "record-again");
  checkCount(formNumber(form.get("clipCount")));
  return { clip, version: requireVersion(formNumber(form.get("version"))) };
}

function formNumber(value: FormDataEntryValue | null): number {
  return typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
}

async function readSample(sampleId: SampleId, signal: AbortSignal): Promise<File> {
  const name = `${sampleId}.mp4`;
  const bytes = await readFile(join(process.cwd(), "public", "samples", name), { signal }).catch((error: unknown) => {
    signal.throwIfAborted();
    throw error;
  });
  return new File([bytes], name, { type: "video/mp4" });
}

async function deleteUploadedFile(provider: Provider, fileId: string): Promise<Cleanup> {
  try {
    // The work signal may already be aborted when polling times out.
    await withDeadline(CLEANUP_DEADLINE_MS, (signal) => provider.deleteFile(fileId, signal));
    return { status: "deleted" };
  } catch (error) {
    return { status: "failed", ...upstreamDetails(error) };
  }
}

export async function POST(request: Request) {
  const models: RecogniseResult["models"] = {
    glance: { model: recognitionModels.glance, jobId: null },
    gaze: { model: recognitionModels.gaze, jobId: null },
  };
  const drafts: Partial<Record<Model, LiveDraft>> = {};
  const domainDrafts: Partial<Record<Model, ModelDraft>> = {};
  let version: number | null = null;
  let sampleId: SampleId | null = null;
  let cleanup: Cleanup = { status: "not-needed" };
  let failure: ReturnType<typeof routeFailure> | null = null;
  let uploaded: { provider: Provider; fileId: string } | undefined;

  try {
    const failures = await withDeadline(WORK_DEADLINE_MS, async (signal) => {
      const input = await readInput(request);
      signal.throwIfAborted();
      version = input.version;
      sampleId = "sampleId" in input ? input.sampleId : null;
      const provider = providerFor(request);
      const clip = "clip" in input ? input.clip : await readSample(input.sampleId, signal);
      signal.throwIfAborted();
      cleanup = { status: "not-attempted" };
      const fileId = await provider.upload(clip, signal);
      uploaded = { provider, fileId };
      await provider.waitForFile(fileId, signal);

      // Each leg handles its own failure so cleanup waits for both legs to settle.
      return Promise.all(roles.map(async (role) => {
        try {
          const job = await provider.startTranslation(role, fileId, signal);
          models[role] = { model: job.model, jobId: job.id };
          const { upstreamStatus, ...draft } = await job.wait(signal);
          domainDrafts[role] = { status: "ready", text: draft.text };
          if (!isUsableDraft(draft.text)) {
            throw new RequestError(422, "no-signing-recognised", "record-again", upstreamStatus);
          }
          drafts[role] = draft;
          return null;
        } catch (cause) {
          const failure = routeFailure(cause);
          models[role].error = failure.error;
          if (!domainDrafts[role]) domainDrafts[role] = { status: "failed" };
          return failure;
        }
      }));
    });

    failure = failures.find((result) => result?.error.code === "quota-exceeded" || result?.error.code === "insufficient-credits")
      ?? failures.find((result) => result?.error.code === "timeout")
      ?? failures.find((result) => result && result.error.code !== "no-signing-recognised")
      ?? failures.find((result) => result)
      ?? null;
  } catch (cause) {
    failure = routeFailure(cause);
  } finally {
    if (uploaded) cleanup = await deleteUploadedFile(uploaded.provider, uploaded.fileId);
  }

  const receipt = { source: "live" as const, pool: poolFor(request), sampleId, models, cleanup };
  const { glance, gaze } = drafts;
  if (failure || version === null || !glance || !gaze) {
    const { status, error } = failure ?? routeFailure(null);
    return Response.json({
      ...receipt, ok: false, version, drafts, error,
      comparison: Object.keys(domainDrafts).length ? compareDrafts(domainDrafts) : null,
    } satisfies RecogniseResult, { status });
  }
  return Response.json({
    ...receipt, ok: true, version, drafts: { glance, gaze }, comparison: compareDrafts(domainDrafts),
  } satisfies RecogniseResult, { status: 200 });
}
