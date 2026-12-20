import { extractKeyValues } from "./key-values";

export const KEY_VALUE_RULE_VERSION = 1;

export type Model = "glance" | "gaze";
export type ModelDraft = { status: "ready"; text: string } | { status: "failed" };
export type KeyValueKind = "number" | "time" | "date" | "drug";

export type KeyValueChip = {
  kind: KeyValueKind;
  value: string;
  start: number;
  end: number;
};

export type DraftReading = {
  text: string;
  chips: readonly KeyValueChip[];
};

export type HoldReason = "model-missing" | "model-failed" | "empty-draft" | "draft-disagreement";

export type DraftComparison = { ruleVersion: number } & (
  | { held: false; reason: null; readings: Readonly<Record<Model, DraftReading>> }
  | { held: true; reason: HoldReason; readings: Readonly<Partial<Record<Model, DraftReading>>> }
);

export function analyzeDraft(text: string): DraftReading {
  return { text, chips: extractKeyValues(text) };
}

function words(text: string): string[] {
  return text.toLowerCase().replace(/['’]/g, "").split(/[\p{P}\s]+/u).filter(Boolean);
}

export function isUsableDraft(text: string | undefined): text is string {
  return text !== undefined && words(text).length > 0;
}

function normalizedDraft({ text, chips }: DraftReading): string[] {
  const tokens: string[] = [];
  let end = 0;
  for (const chip of chips) {
    tokens.push(...words(text.slice(end, chip.start)), `${chip.kind}:${chip.value}`);
    end = chip.end;
  }
  tokens.push(...words(text.slice(end)));
  return tokens;
}

export function compareDrafts(drafts: Readonly<Partial<Record<Model, ModelDraft>>>): DraftComparison {
  const readings: Partial<Record<Model, DraftReading>> = {};
  let emptyDraft = false;
  for (const model of ["glance", "gaze"] as const) {
    const draft = drafts[model];
    if (draft?.status !== "ready") continue;
    if (isUsableDraft(draft.text)) readings[model] = analyzeDraft(draft.text);
    else emptyDraft = true;
  }
  const result = { ruleVersion: KEY_VALUE_RULE_VERSION, readings };
  if (drafts.glance?.status === "failed" || drafts.gaze?.status === "failed") {
    return { ...result, held: true, reason: "model-failed" };
  }
  if (emptyDraft) return { ...result, held: true, reason: "empty-draft" };
  if (!readings.glance || !readings.gaze) return { ...result, held: true, reason: "model-missing" };

  const glance = normalizedDraft(readings.glance);
  const gaze = normalizedDraft(readings.gaze);
  if (glance.length !== gaze.length || glance.some((token, index) => token !== gaze[index])) {
    return { ...result, held: true, reason: "draft-disagreement" };
  }
  return { ...result, held: false, reason: null, readings: { glance: readings.glance, gaze: readings.gaze } };
}
