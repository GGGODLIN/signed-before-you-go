import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as readBack } from "../app/api/read-back/route";
import { POST as recognise } from "../app/api/recognise/route";
import { createProvider, decodeGeneration, decodeTranslation, ProviderError, type Provider } from "./sign-speak";

vi.mock(import("./sign-speak"), async (importOriginal) => ({
  ...await importOriginal(),
  createProvider: vi.fn(),
}));

const fileId = "file_fixture";
const sampleId = "metformin-dose";
const publicKey = "synthetic-public-key";
const judgeKey = "synthetic-judge-key";
const passcode = "synthetic-judge-passcode";
const draft = {
  text: "I take 5 milligrams twice a day.",
  segments: [{ id: "seg_fixture", start: 0.3, end: 4.8, text: "I take 5 milligrams twice a day." }],
  confidence: 0.90,
};
const generation = { url: "https://video.example/short-lived", durationSeconds: 4.85, expiresAt: 1797760663 };

const fake = {
  upload: vi.fn<Provider["upload"]>(),
  waitForFile: vi.fn<Provider["waitForFile"]>(),
  startTranslation: vi.fn<Provider["startTranslation"]>(),
  startGeneration: vi.fn<Provider["startGeneration"]>(),
  deleteFile: vi.fn<Provider["deleteFile"]>(),
};

function headers(code?: string) {
  return code === undefined ? undefined : { "x-judge-passcode": code };
}

function jsonRequest(path: string, body: object, code?: string) {
  return new Request(`http://localhost/api/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers(code) },
    body: JSON.stringify(body),
  });
}

function clipRequest({ code, duration = "10", count = "3", version = "7", type = "video/webm", bytes = 4 }:
  { code?: string; duration?: string; count?: string; version?: string; type?: string; bytes?: number } = {}) {
  const form = new FormData();
  form.set("clip", new File([new Uint8Array(bytes)], "clip", { type }));
  form.set("durationSeconds", duration);
  form.set("clipCount", count);
  form.set("version", version);
  return new Request("http://localhost/api/recognise", { method: "POST", body: form, headers: headers(code) });
}

function sampleRequest(code?: string, override: object = {}) {
  return jsonRequest("recognise", { sampleId, clipCount: 3, version: 7, ...override }, code);
}

function readBackRequest(code?: string, override: object = {}) {
  return jsonRequest("read-back", { text: draft.text, requestedVersion: 7, currentVersion: 7, ...override }, code);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SIGN_SPEAK_KEY_PUBLIC", publicKey);
  vi.stubEnv("SIGN_SPEAK_KEY_JUDGE", judgeKey);
  vi.stubEnv("JUDGE_PASSCODE", passcode);
  vi.mocked(createProvider).mockReturnValue(fake);
  fake.upload.mockResolvedValue(fileId);
  fake.waitForFile.mockResolvedValue(undefined);
  fake.deleteFile.mockResolvedValue(undefined);
  fake.startTranslation.mockImplementation(async (model) => ({
    id: `job_${model}`,
    model: `iris.5.${model}`,
    wait: async () => decodeTranslation(draft, 200),
  }));
  fake.startGeneration.mockResolvedValue({ id: "gen_fixture", model: "slg.3.md", wait: async () => generation });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const callers = [
  { caller: "no passcode", code: undefined, key: publicKey },
  { caller: "wrong passcode", code: "wrong-judge-passcode", key: publicKey },
  { caller: "valid passcode", code: passcode, key: judgeKey },
];

const lanes = [
  { lane: "recognise upload", call: (code?: string) => recognise(clipRequest({ code })), operation: "upload" },
  { lane: "recognise sample", call: (code?: string) => recognise(sampleRequest(code)), operation: "upload" },
  { lane: "read-back", call: (code?: string) => readBack(readBackRequest(code)), operation: "startGeneration" },
] as const;

it.each(lanes.flatMap((lane) => callers.map((caller) => ({ ...lane, ...caller }))))(
  "selects the expected key for $lane with $caller",
  async ({ call, code, key, operation }) => {
    const response = await call(code);
    const result = await response.json();
    expect(response.status).toBe(200);
    expect(result.ok).toBe(true);
    expect(vi.mocked(createProvider).mock.calls).toEqual([[key]]);
    expect(fake[operation].mock.calls.length).toBeGreaterThan(0);
  },
);

it.each(lanes.flatMap((lane) => callers.map((caller) => ({ ...lane, ...caller }))))(
  "reports the pool whose key served $lane with $caller",
  async ({ call, code, key }) => {
    const result = await (await call(code)).json();
    expect(result.pool).toBe(key === judgeKey ? "judge" : "public");
  },
);

it.each(callers)("reports the selected pool on requests refused before the provider, with $caller", async ({ code, key }) => {
  const pool = key === judgeKey ? "judge" : "public";
  const unknownSample = await recognise(sampleRequest(code, { sampleId: "unknown-sample" }));
  const staleReadBack = await readBack(readBackRequest(code, { requestedVersion: 6 }));
  expect([unknownSample.status, staleReadBack.status]).toEqual([400, 409]);
  expect((await unknownSample.json()).pool).toBe(pool);
  expect((await staleReadBack.json()).pool).toBe(pool);
  expect(createProvider).not.toHaveBeenCalled();
});

it("uploads once and deletes the shared file only after both translations finish", async () => {
  let finishGlance!: () => void;
  const glanceMayFinish = new Promise<void>((resolve) => { finishGlance = resolve; });
  let gazeStarted!: () => void;
  const gazeIsWaiting = new Promise<void>((resolve) => { gazeStarted = resolve; });
  fake.startTranslation.mockImplementation(async (model) => ({
    id: `job_${model}`,
    model: `iris.5.${model}`,
    wait: async () => {
      if (model === "glance") await glanceMayFinish;
      else gazeStarted();
      return decodeTranslation(draft, 200);
    },
  }));
  const pending = recognise(clipRequest());
  await Promise.race([gazeIsWaiting, pending]);
  const deletesBeforeBothFinish = fake.deleteFile.mock.calls.length;
  finishGlance();
  const result = await (await pending).json();
  expect(fake.upload).toHaveBeenCalledTimes(1);
  expect(fake.waitForFile).toHaveBeenCalledWith(fileId, expect.any(AbortSignal));
  expect(fake.startTranslation.mock.calls.map(([model, id]) => [model, id])).toEqual([
    ["glance", fileId], ["gaze", fileId],
  ]);
  expect(deletesBeforeBothFinish).toBe(0);
  expect(fake.deleteFile).toHaveBeenCalledExactlyOnceWith(fileId, expect.any(AbortSignal));
  expect(result).toMatchObject({ cleanup: { status: "deleted" }, version: 7 });
});

it("uploads the bundled sample once, shares its file id across both jobs, and deletes it after success", async () => {
  const name = `${sampleId}.mp4`;
  const { size } = await stat(resolve(process.cwd(), "public/samples", name));
  const response = await recognise(sampleRequest());
  expect(response.status).toBe(200);
  expect(fake.upload).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ name, size, type: "video/mp4" }), expect.any(AbortSignal),
  );
  expect(fake.upload.mock.calls[0]?.[0]).toBeInstanceOf(File);
  expect(fake.waitForFile).toHaveBeenCalledExactlyOnceWith(fileId, expect.any(AbortSignal));
  expect(fake.startTranslation.mock.calls.map(([model, id]) => [model, id])).toEqual([
    ["glance", fileId], ["gaze", fileId],
  ]);
  expect(fake.deleteFile).toHaveBeenCalledExactlyOnceWith(fileId, expect.any(AbortSignal));
  expect(await response.json()).toMatchObject({
    ok: true, sampleId, cleanup: { status: "deleted" }, drafts: { gaze: { text: draft.text } },
  });
});

it("deletes the bundled sample after one translation job fails", async () => {
  fake.startTranslation.mockResolvedValueOnce({
    id: "job_failed", model: "iris.5.glance",
    wait: async () => { throw new ProviderError("job", 200, "inference_failed"); },
  });
  const response = await recognise(sampleRequest());
  expect(response.status).toBe(502);
  expect(fake.deleteFile).toHaveBeenCalledExactlyOnceWith(fileId, expect.any(AbortSignal));
  expect(await response.json()).toMatchObject({
    ok: false, sampleId, cleanup: { status: "deleted" },
    error: { code: "job-failed", upstreamCode: "inference_failed" }, drafts: { gaze: { text: draft.text } },
  });
});

it("refuses an unknown sample id before contacting the provider", async () => {
  const response = await recognise(sampleRequest(undefined, { sampleId: "unknown-sample" }));
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "invalid-sample" } });
  expect(createProvider).not.toHaveBeenCalled();
});

it.each([
  { duration: "9.9", count: "3", status: 200, code: null },
  { duration: "10", count: "3", status: 200, code: null },
  { duration: "10.1", count: "3", status: 400, code: "clip-too-long" },
  { duration: "10", count: "4", status: 400, code: "too-many-clips" },
])("enforces the clip caps ($duration s, $count clips)", async ({ status, code, ...input }) => {
  const response = await recognise(clipRequest(input));
  const result = await response.json();
  expect(response.status).toBe(status);
  if (code) expect(result.error).toMatchObject({ code, action: expect.any(String) });
  else expect(result.drafts.glance.text).toBe(draft.text);
  expect(fake.upload).toHaveBeenCalledTimes(code ? 0 : 1);
});

it.each([
  { type: "video/webm", bytes: 4_000_000, status: 200 },
  { type: "video/webm;codecs=vp9", bytes: 4, status: 200 },
  { type: "video/mp4; codecs=avc1", bytes: 4, status: 200 },
  { type: "text/plain", bytes: 4, status: 422, code: "unsupported-media" },
  { type: "video/webm", bytes: 4_000_001, status: 413, code: "clip-too-large" },
])("checks clip type $type and size $bytes before upload", async ({ type, bytes, status, code }) => {
  const response = await recognise(clipRequest({ type, bytes }));
  expect(response.status).toBe(status);
  if (code) {
    expect(await response.json()).toMatchObject({ error: { code, action: "record-again" } });
    expect(fake.upload).not.toHaveBeenCalled();
  } else {
    expect(fake.upload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ size: bytes }), expect.any(AbortSignal));
  }
});

it("enforces the same run count on the sample path", async () => {
  const response = await recognise(sampleRequest(undefined, { clipCount: 4 }));
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "too-many-clips" } });
  expect(createProvider).not.toHaveBeenCalled();
});

it.each([
  { upstreamStatus: 402, upstreamCode: "insufficient_credits", status: 402, code: "insufficient-credits", action: "try-sample" },
  { upstreamStatus: 429, upstreamCode: "quota_exceeded", status: 429, code: "quota-exceeded", action: "try-sample" },
  { upstreamStatus: 429, upstreamCode: "rate_limited", status: 429, code: "rate-limited", action: "skip" },
  { upstreamStatus: 503, upstreamCode: "overloaded", status: 502, code: "provider-unavailable", action: "try-sample" },
  { upstreamStatus: 400, upstreamCode: "unsupported_media", status: 422, code: "unsupported-media", action: "record-again" },
  { upstreamStatus: 413, upstreamCode: "payload_too_large", status: 413, code: "clip-too-large", action: "record-again" },
])("returns $code and preserves HTTP $upstreamStatus/$upstreamCode", async ({ status, ...expected }) => {
  fake.startTranslation.mockRejectedValue(new ProviderError("http", expected.upstreamStatus, expected.upstreamCode));
  const response = await recognise(clipRequest());
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({
    ok: false, error: expected, cleanup: { status: "deleted" }, comparison: { reason: "model-failed" },
  });
  expect(fake.deleteFile).toHaveBeenCalledWith(fileId, expect.any(AbortSignal));
});

it.each([
  { limited: "gaze", status: 429, upstreamCode: "quota_exceeded", code: "quota-exceeded" },
  { limited: "glance", status: 402, upstreamCode: "insufficient_credits", code: "insufficient-credits" },
])("offers the sample for $limited $code when the other model fails", async ({ limited, status, upstreamCode, code }) => {
  fake.startTranslation.mockImplementation(async (model) => {
    if (model === limited) throw new ProviderError("http", status, upstreamCode);
    return {
      id: `job_${model}`, model: `iris.5.${model}`,
      wait: async () => { throw new ProviderError("job", 200, "inference_failed"); },
    };
  });
  const other = limited === "glance" ? "gaze" : "glance";
  const response = await recognise(clipRequest());
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({
    error: { code, action: "try-sample", upstreamCode },
    models: { [limited]: { error: { code } }, [other]: { error: { code: "job-failed" } } },
  });
});

it("keeps the successful reading and both job ids when another job fails", async () => {
  fake.startTranslation.mockImplementationOnce(async () => ({
    id: "job_failed", model: "iris.5.glance",
    wait: async () => { throw new ProviderError("job", 200, "inference_failed"); },
  }));
  const response = await recognise(clipRequest());
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({
    ok: false, cleanup: { status: "deleted" },
    error: { code: "job-failed", action: "skip", upstreamStatus: 200, upstreamCode: "inference_failed" },
    models: { glance: { jobId: "job_failed" }, gaze: { jobId: "job_gaze" } },
    comparison: { held: true, reason: "model-failed", readings: { gaze: { text: draft.text } } },
    drafts: { gaze: { text: draft.text } },
  });
  expect(fake.deleteFile).toHaveBeenCalledExactlyOnceWith(fileId, expect.any(AbortSignal));
});

it("asks to record again and deletes the clip when a translation job fails with unsupported_media", async () => {
  fake.startTranslation.mockResolvedValueOnce({
    id: "job_unsupported", model: "iris.5.glance",
    wait: async () => { throw new ProviderError("job", 200, "unsupported_media"); },
  });
  const response = await recognise(clipRequest({ duration: "2", count: "1", version: "1" }));
  expect({ http: response.status, ...await response.json() }).toMatchObject({
    http: 422, ok: false, version: 1, cleanup: { status: "deleted" },
    error: { code: "unsupported-media", action: "record-again", upstreamStatus: 200, upstreamCode: "unsupported_media" },
    models: { glance: { jobId: "job_unsupported" }, gaze: { jobId: "job_gaze" } },
    drafts: { gaze: { text: draft.text } },
  });
  expect(fake.deleteFile).toHaveBeenCalledExactlyOnceWith(fileId, expect.any(AbortSignal));
});

it("stops polling at 200 seconds and deletes using a fresh signal before returning timeout", async () => {
  vi.useFakeTimers();
  let polls = 0;
  let pollStarted!: () => void;
  const bothPolling = new Promise<void>((resolve) => { pollStarted = resolve; });
  fake.startTranslation.mockImplementation(async (model) => ({
    id: `job_${model}`,
    model: `iris.5.${model}`,
    wait: (signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      if (++polls === 2) pollStarted();
    }),
  }));
  fake.deleteFile.mockImplementation(async (_, signal) => { signal.throwIfAborted(); });
  const pending = recognise(clipRequest());
  await Promise.race([bothPolling, pending]);
  await vi.advanceTimersByTimeAsync(200_000);
  const response = await pending;
  expect(response.status).toBe(504);
  expect(await response.json()).toMatchObject({
    error: { code: "timeout" }, cleanup: { status: "deleted" },
    models: { glance: { jobId: "job_glance" }, gaze: { jobId: "job_gaze" } },
  });
  expect(polls).toBe(2);
  expect(fake.deleteFile).toHaveBeenCalledExactlyOnceWith(fileId, expect.any(AbortSignal));
});

it("reports deletion failure independently of successful recognition", async () => {
  fake.deleteFile.mockRejectedValue(new ProviderError("http", 503, "unavailable"));
  const response = await recognise(clipRequest());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    ok: true, drafts: { gaze: { text: draft.text } },
    cleanup: { status: "failed", upstreamStatus: 503, upstreamCode: "unavailable" },
  });
});

it.each(["", "  \n  ", "..."])("maps completed empty translation (%j) to no signing recognised", async (text) => {
  fake.startTranslation.mockResolvedValueOnce({
    id: "job_blank", model: "iris.5.glance",
    wait: async () => decodeTranslation({ text, segments: [], confidence: null }, 200),
  });
  const response = await recognise(sampleRequest());
  expect(response.status).toBe(422);
  const result = await response.json();
  expect(result).toMatchObject({
    error: { code: "no-signing-recognised", action: "record-again", upstreamStatus: 200, upstreamCode: null },
    models: { glance: { jobId: "job_blank" }, gaze: { jobId: "job_gaze" } },
    comparison: { held: true, reason: "empty-draft" },
  });
  expect(result.drafts.glance).toBeUndefined();
  expect(result.drafts.gaze.text).toBe(draft.text);
  expect(result.comparison.readings).toEqual({ gaze: expect.objectContaining({ text: draft.text }) });
});

it.each(["text", "segments", "confidence"] as const)("reports missing %s as an upstream shape error", async (field) => {
  const malformed: Partial<typeof draft> = { ...draft };
  delete malformed[field];
  fake.startTranslation.mockResolvedValueOnce({
    id: "job_malformed", model: "iris.5.glance", wait: async () => decodeTranslation(malformed, 200),
  });
  const response = await recognise(sampleRequest());
  expect(response.status).toBe(502);
  const result = await response.json();
  expect(result).toMatchObject({
    error: { code: "upstream-shape", action: "skip", upstreamStatus: 200, upstreamCode: null },
    models: { glance: { jobId: "job_malformed" } }, comparison: { held: true, reason: "model-failed" },
  });
  expect(result.drafts.glance).toBeUndefined();
  expect(result.drafts.gaze.text).toBe(draft.text);
});

it("returns live job ids, raw draft fields and the server's disagreement and key values", async () => {
  const gaze = { ...draft, text: "I take metformin 500 milligrams twice a day.", confidence: 0.991 };
  fake.startTranslation.mockResolvedValueOnce({
    id: "job_glance", model: "iris.5.glance", wait: async () => decodeTranslation(draft, 200),
  }).mockResolvedValueOnce({
    id: "job_gaze", model: "iris.5.gaze", wait: async () => decodeTranslation(gaze, 200),
  });
  const result = await (await recognise(sampleRequest())).json();
  expect(result).toMatchObject({
    ok: true, source: "live", sampleId, version: 7,
    models: {
      glance: { model: "iris.5.glance", jobId: "job_glance" }, gaze: { model: "iris.5.gaze", jobId: "job_gaze" },
    },
    drafts: { glance: draft, gaze },
    comparison: { held: true, reason: "draft-disagreement", ruleVersion: 1, readings: {
      glance: { text: draft.text, chips: [{ kind: "number", value: "5" }] },
      gaze: { text: gaze.text, chips: [{ kind: "drug", value: "metformin" }, { kind: "number", value: "500" }] },
    } },
  });
});

describe("read-back", () => {
  it.each([
    { fields: {}, status: 200, durationSeconds: null },
    { fields: { duration_sec: 4.85 }, status: 200, durationSeconds: 4.85 },
    { fields: { duration_sec: 0 }, status: 502 },
    { fields: { duration_sec: Infinity }, status: 502 },
    { fields: { duration_sec: null }, status: 502 },
  ])("validates optional generation duration ($fields)", async ({ fields, status, durationSeconds }) => {
    fake.startGeneration.mockResolvedValueOnce({
      id: "gen_fixture", model: "slg.3.md",
      wait: async () => decodeGeneration({
        output: { file_id: "asset_fixture", url: generation.url, expires_at: generation.expiresAt, ...fields },
      }, 200),
    });
    const response = await readBack(readBackRequest());
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject(status === 200
      ? { ok: true, generationId: "gen_fixture", durationSeconds }
      : { ok: false, error: { code: "upstream-shape" } });
  });

  it("accepts 2,000 characters and refuses longer read-back text before generation", async () => {
    const text = "x".repeat(2_000);
    expect((await readBack(readBackRequest(undefined, { text }))).status).toBe(200);
    expect(fake.startGeneration).toHaveBeenCalledExactlyOnceWith(text, expect.any(AbortSignal));
    fake.startGeneration.mockClear();
    const response = await readBack(readBackRequest(undefined, { text: `${text}x` }));
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "read-back-too-long" } });
    expect(fake.startGeneration).not.toHaveBeenCalled();
  });

  it("rejects a read-back JSON body beyond 16 KiB before generation", async () => {
    const payload = JSON.stringify({ text: draft.text, requestedVersion: 7, currentVersion: 7 });
    const atLimit = payload.padEnd(16 * 1024);
    const request = (body: string) => new Request("http://localhost/api/read-back", { method: "POST", body });
    expect((await readBack(request(atLimit))).status).toBe(200);
    expect(fake.startGeneration).toHaveBeenCalledExactlyOnceWith(draft.text, expect.any(AbortSignal));
    fake.startGeneration.mockClear();
    const response = await readBack(request(`${atLimit} `));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "request-too-large" } });
    expect(fake.startGeneration).not.toHaveBeenCalled();
  });

  it("refuses a stale requested version before contacting the provider", async () => {
    const response = await readBack(readBackRequest(undefined, { requestedVersion: 6 }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "version-mismatch" }, version: 6, generationId: null });
    expect(createProvider).not.toHaveBeenCalled();
  });

  it("returns the short-lived asset, generation id, model and the requested version", async () => {
    const response = await readBack(readBackRequest());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true, source: "live", pool: "public", version: 7, model: "slg.3.md", generationId: "gen_fixture", ...generation,
    });
    expect(fake.startGeneration).toHaveBeenCalledExactlyOnceWith(draft.text, expect.any(AbortSignal));
  });
});
