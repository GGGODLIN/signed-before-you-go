import type { Model } from "../domain/drafts";
import { readBackPlan, type Basis, type Entry, type Origin, type ReadBackState } from "./state";

export const LIVE_INPUT = "pre-recorded input · live IRIS 5";
export const LIVE_RECORDING = "your recording · live IRIS 5";
export const REPLAYED = "replayed sample";

function originParts(origin: Origin, entry: Entry, models: readonly Model[]): string[] {
  const receipts = models.flatMap((model) => [origin.models[model].model, origin.models[model].jobId ?? "no job id"]);
  if (origin.kind === "live") return [entry.recording ? LIVE_RECORDING : LIVE_INPUT, ...receipts];
  return [REPLAYED, entry.sampleId ?? "unknown sample", origin.reason, `saved run ${origin.recordedOn}`, ...receipts];
}

function basisParts(basis: Basis): string[] {
  return [basis.chosen ? "chosen by me" : "", basis.edited ? "edited by me" : ""].filter(Boolean);
}

export function readingLabel(entry: Entry, model: Model): string {
  return entry.origin ? originParts(entry.origin, entry, [model]).join(" · ") : "source unknown";
}

export function draftLabel(entry: Entry): string {
  if (!entry.origin) return "source unknown";
  const models = entry.basis.chosen ? [entry.basis.chosen] : (["glance", "gaze"] as const);
  return [...originParts(entry.origin, entry, models), ...basisParts(entry.basis)].join(" · ");
}

export function readBackLabel(entry: Entry, readBack: Extract<ReadBackState, { status: "ready" }>): string {
  const readings = readBack.readings ?? readBackPlan(entry)?.readings ?? [];
  const parts = entry.origin ? [...originParts(entry.origin, entry, readings), ...basisParts(entry.basis)] : ["source unknown"];
  return `${parts.join(" · ")} · avatar: live · ${readBack.model} · ${readBack.generationId}`;
}
