import type { LiveDraft, SampleId } from "../domain/api";
import type { DraftComparison, Model } from "../domain/drafts";
import saved from "./replays.json";

// Saved from real IRIS 5 runs on the bundled sample clips. The comparison was produced
// by the server's compareDrafts when the file was written, so the browser never computes it.
export type Replay = {
  sampleId: SampleId;
  source: "replayed sample";
  recordedOn: string;
  models: Record<Model, { model: string; jobId: string }>;
  drafts: Record<Model, LiveDraft>;
  comparison: DraftComparison;
};

export const replays = saved as Record<SampleId, Replay>;
