import type { CapResult } from "./caps";
import type { DraftComparison, Model } from "./drafts";

export const sampleIds = ["appointment-three-oclock", "metformin-dose", "penicillin-allergy"] as const;
export type SampleId = typeof sampleIds[number];

// Which Sign-Speak key served the request: the judge key only after a valid passcode.
export type Pool = "public" | "judge";

type ActionCode = Extract<CapResult, { ok: false }>["reason"]
  | "invalid-request" | "invalid-sample" | "clip-too-large" | "missing-pool-key"
  | "timeout" | "insufficient-credits" | "quota-exceeded" | "rate-limited"
  | "provider-unavailable" | "job-failed" | "upstream-shape" | "upstream-rejected"
  | "unsupported-media" | "no-signing-recognised" | "read-back-too-long" | "request-too-large";

export type RouteError = {
  code: ActionCode;
  action: "record-again" | "skip" | "try-sample";
  upstreamStatus: number | null;
  upstreamCode: string | null;
};

export type LiveDraft = {
  text: string;
  segments: { id: string; start: number; end: number; text: string }[];
  confidence: number | null;
};

export type Cleanup =
  | { status: "not-needed" | "not-attempted" | "deleted" }
  | { status: "failed"; upstreamStatus: number | null; upstreamCode: string | null };

type TranslationReceipt = { model: string; jobId: string | null; error?: RouteError };

type RecogniseReceipt = {
  source: "live";
  pool: Pool;
  version: number | null;
  sampleId: SampleId | null;
  models: Record<Model, TranslationReceipt>;
  drafts: Partial<Record<Model, LiveDraft>>;
  cleanup: Cleanup;
};

export type RecogniseResult = RecogniseReceipt & (
  | { ok: true; version: number; drafts: Record<Model, LiveDraft>; comparison: DraftComparison }
  | { ok: false; error: RouteError; comparison: DraftComparison | null }
);

export type ReadBackAsset = { url: string; durationSeconds: number | null; expiresAt: number };

export type ReadBackResult = { source: "live"; pool: Pool; model: string } & (
  | ({ ok: true; version: number; generationId: string } & ReadBackAsset)
  | { ok: false; version: number | null; generationId: string | null; error: RouteError }
);
