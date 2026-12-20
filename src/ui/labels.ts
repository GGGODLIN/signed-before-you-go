import type { Model } from "../domain/drafts";
import type { Basis, Entry, Origin, ReadBackState } from "./state";

export const LIVE_INPUT = "pre-recorded input · live IRIS 5";
export const REPLAYED = "replayed sample";

function originParts(origin: Origin, sampleId: string, models: readonly Model[]): string[] {
  const receipts = models.flatMap((model) => [origin.models[model].model, origin.models[model].jobId ?? "no job id"]);
  return origin.kind === "live"
    ? [LIVE_INPUT, ...receipts]
    : [REPLAYED, sampleId, origin.reason, `saved run ${origin.recordedOn}`, ...receipts];
}

function basisParts(basis: Basis): string[] {
  return [basis.chosen ? "chosen by me" : "", basis.edited ? "edited by me" : ""].filter(Boolean);
}

export function readingLabel(entry: Entry, model: Model): string {
  return entry.origin ? originParts(entry.origin, entry.sampleId, [model]).join(" · ") : "source unknown";
}

export function draftLabel(entry: Entry): string {
  if (!entry.origin) return "source unknown";
  const models = entry.basis.chosen ? [entry.basis.chosen] : (["glance", "gaze"] as const);
  return [...originParts(entry.origin, entry.sampleId, models), ...basisParts(entry.basis)].join(" · ");
}

export function readBackLabel(entry: Entry, readBack: Extract<ReadBackState, { status: "ready" }>): string {
  const base = entry.item.draft ? draftLabel(entry) : entry.origin
    ? originParts(entry.origin, entry.sampleId, ["glance", "gaze"]).join(" · ")
    : "source unknown";
  return `${base} · avatar read-back · ${readBack.model} · ${readBack.generationId}`;
}
