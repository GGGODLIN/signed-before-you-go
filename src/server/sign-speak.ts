import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type { LiveDraft, ReadBackAsset } from "../domain/api";
import type { Model } from "../domain/drafts";
import { asRecord } from "./as-record";

const API = "https://api.sign-speak.com/v1";
const AVATAR = "default-female";
const POLL_INTERVAL_MS = 2_000;

export const recognitionModels: Readonly<Record<Model, string>> = { glance: "iris.5.glance", gaze: "iris.5.gaze" };
export const readBackModel = "slg.3.md";

export type Translation = LiveDraft & { upstreamStatus: number };
export type Job<Result> = { id: string; model: string; wait(signal: AbortSignal): Promise<Result> };

export interface Provider {
  upload(clip: File, signal: AbortSignal): Promise<string>;
  waitForFile(fileId: string, signal: AbortSignal): Promise<void>;
  startTranslation(model: Model, fileId: string, signal: AbortSignal): Promise<Job<Translation>>;
  startGeneration(text: string, signal: AbortSignal): Promise<Job<ReadBackAsset>>;
  deleteFile(fileId: string, signal: AbortSignal): Promise<void>;
}

export class ProviderError extends Error {
  constructor(
    readonly kind: "http" | "job" | "shape" | "network",
    readonly upstreamStatus: number | null,
    readonly upstreamCode: string | null,
  ) {
    super(kind);
  }
}

function errorCode(body: Record<string, unknown> | null): string | null {
  const code = asRecord(body?.error)?.code;
  return typeof code === "string" ? code : null;
}

function shapeError(status: number) {
  return new ProviderError("shape", status, null);
}

export function decodeTranslation(response: unknown, status: number): Translation {
  const { text, confidence, segments } = asRecord(response) ?? {};
  if (typeof text !== "string" || (confidence !== null && typeof confidence !== "number") || !Array.isArray(segments)) {
    throw shapeError(status);
  }
  const decodedSegments = segments.map((entry: unknown) => {
    const { id, start, end, text } = asRecord(entry) ?? {};
    if (typeof id !== "string" || typeof start !== "number" || typeof end !== "number" || typeof text !== "string") {
      throw shapeError(status);
    }
    return { id, start, end, text };
  });
  return { text, confidence, segments: decodedSegments, upstreamStatus: status };
}

export function decodeGeneration(body: Record<string, unknown>, status: number): ReadBackAsset {
  const { url, duration_sec: durationSeconds, expires_at: expiresAt } = asRecord(body.output) ?? {};
  if (typeof url !== "string" || !URL.canParse(url) || new URL(url).protocol !== "https:"
    || (durationSeconds !== undefined && (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0))
    || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) {
    throw shapeError(status);
  }
  return { url, durationSeconds: durationSeconds ?? null, expiresAt };
}

async function waitForPoll(signal: AbortSignal) {
  try {
    await delay(POLL_INTERVAL_MS, undefined, { signal });
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
}

export function createProvider(key: string): Provider {
  async function send(path: string, signal: AbortSignal, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${key}`);
    try {
      return await fetch(`${API}${path}`, { ...init, headers, signal, cache: "no-store", redirect: "error" });
    } catch {
      signal.throwIfAborted();
      throw new ProviderError("network", null, null);
    }
  }

  async function readBody(response: Response, signal: AbortSignal) {
    try {
      const value: unknown = await response.json();
      return asRecord(value);
    } catch {
      signal.throwIfAborted();
      return null;
    }
  }

  async function call(path: string, signal: AbortSignal, init?: RequestInit) {
    const response = await send(path, signal, init);
    const { status } = response;
    const body = await readBody(response, signal);
    if (!response.ok) throw new ProviderError("http", status, errorCode(body));
    if (body === null) throw shapeError(status);
    return { body, status };
  }

  async function start<Result>(
    path: string,
    model: string,
    parameters: object,
    signal: AbortSignal,
    decode: (body: Record<string, unknown>, status: number) => Result,
  ): Promise<Job<Result>> {
    const created = await call(path, signal, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ model, ...parameters }),
    });
    const { id, model: actualModel } = created.body;
    if (typeof id !== "string" || !id || typeof actualModel !== "string" || !actualModel) {
      throw shapeError(created.status);
    }

    return {
      id,
      model: actualModel,
      async wait(signal) {
        let current = created;
        while (true) {
          const { body, status } = current;
          if (body.status === "completed") return decode(body, status);
          if (body.status === "failed" || body.status === "canceled") {
            throw new ProviderError("job", status, errorCode(body));
          }
          if (body.status !== "queued" && body.status !== "in_progress") throw shapeError(status);
          await waitForPoll(signal);
          current = await call(`${path}/${encodeURIComponent(id)}`, signal);
        }
      },
    };
  }

  return {
    async upload(clip, signal) {
      const form = new FormData();
      form.append("purpose", "input");
      form.append("file", clip);
      const { body, status } = await call("/files", signal, { method: "POST", body: form });
      if (typeof body.id !== "string" || !body.id) throw shapeError(status);
      return body.id;
    },
    async waitForFile(id, signal) {
      while (true) {
        const { body, status } = await call(`/files/${encodeURIComponent(id)}`, signal);
        if (body.status === "ready") return;
        if (body.status === "rejected") throw new ProviderError("http", status, errorCode(body));
        if (body.status !== "processing") throw shapeError(status);
        await waitForPoll(signal);
      }
    },
    startTranslation(role, fileId, signal) {
      return start("/sign/translations", recognitionModels[role], { input: { file_id: fileId } }, signal, decodeTranslation);
    },
    startGeneration(text, signal) {
      return start("/sign/generations", readBackModel, { input: { text }, avatar: AVATAR }, signal, decodeGeneration);
    },
    async deleteFile(id, signal) {
      const response = await send(`/files/${encodeURIComponent(id)}`, signal, { method: "DELETE" });
      if (response.ok || response.status === 404) return;
      const body = await readBody(response, signal);
      throw new ProviderError("http", response.status, errorCode(body));
    },
  };
}
