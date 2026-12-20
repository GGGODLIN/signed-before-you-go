import { timingSafeEqual } from "node:crypto";
import type { Pool, RouteError } from "../domain/api";
import { asRecord } from "./as-record";
import { createProvider, ProviderError } from "./sign-speak";

export async function readJson(request: Request, maxBytes?: number) {
  const data: unknown = maxBytes === undefined ? await request.json().catch(() => null) : await readBoundedJson(request, maxBytes);
  const body = asRecord(data);
  if (!body) throw new RequestError(400, "invalid-request", "skip");
  return body;
}

async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new RequestError(413, "request-too-large", "skip");
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (error instanceof RequestError) throw error;
    return null;
  } finally {
    reader.releaseLock();
  }
}

export function versionNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: RouteError["code"],
    readonly action: RouteError["action"],
    readonly upstreamStatus: number | null = null,
  ) {
    super(code);
  }
}

function matchesPasscode(provided: string | null, configured: string | undefined): boolean {
  if (provided === null || !configured) return false;
  const expected = Buffer.from(configured);
  const supplied = Buffer.from(provided);
  const padded = Buffer.alloc(expected.length);
  supplied.copy(padded, 0, 0, expected.length);
  return timingSafeEqual(expected, padded) && supplied.length === expected.length;
}

export function poolFor(request: Request): Pool {
  return matchesPasscode(request.headers.get("x-judge-passcode"), process.env.JUDGE_PASSCODE) ? "judge" : "public";
}

export function providerFor(request: Request) {
  const key = poolFor(request) === "judge" ? process.env.SIGN_SPEAK_KEY_JUDGE : process.env.SIGN_SPEAK_KEY_PUBLIC;
  if (!key) throw new RequestError(503, "missing-pool-key", "try-sample");
  return createProvider(key);
}

export const WORK_DEADLINE_MS = 200_000;
export const CLEANUP_DEADLINE_MS = 10_000;

export async function withDeadline<T>(milliseconds: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new RequestError(504, "timeout", "skip")), milliseconds);
  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

export function upstreamDetails(error: unknown): Pick<RouteError, "upstreamStatus" | "upstreamCode"> {
  if (error instanceof ProviderError) {
    return { upstreamStatus: error.upstreamStatus, upstreamCode: error.upstreamCode };
  }
  return { upstreamStatus: error instanceof RequestError ? error.upstreamStatus : null, upstreamCode: null };
}

export function routeFailure(cause: unknown): { status: number; error: RouteError } {
  const failure = (status: number, code: RouteError["code"], action: RouteError["action"]) => ({
    status, error: { code, action, ...upstreamDetails(cause) },
  });
  if (cause instanceof RequestError) return failure(cause.status, cause.code, cause.action);
  if (!(cause instanceof ProviderError)) return failure(500, "provider-unavailable", "try-sample");
  if (cause.kind === "shape") return failure(502, "upstream-shape", "skip");

  const { upstreamStatus, upstreamCode } = cause;
  if (upstreamCode === "unsupported_media") return failure(422, "unsupported-media", "record-again");
  if (cause.kind === "job") return failure(502, "job-failed", "skip");
  if (upstreamStatus === 402) return failure(402, "insufficient-credits", "try-sample");
  if (upstreamStatus === 429 && upstreamCode === "quota_exceeded") return failure(429, "quota-exceeded", "try-sample");
  if (upstreamStatus === 429) return failure(429, "rate-limited", "skip");
  if (upstreamStatus === 413) return failure(413, "clip-too-large", "record-again");
  if (upstreamStatus === null || upstreamStatus >= 500) return failure(502, "provider-unavailable", "try-sample");
  return failure(502, "upstream-rejected", "skip");
}
