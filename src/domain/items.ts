import type { DraftComparison, DraftReading, Model } from "./drafts";

export type Clip = { id: string; durationSeconds: number };

export type VisitItem = {
  id: string;
  clip: Clip;
  currentVersion: number;
  comparison: DraftComparison | null;
  draft: DraftReading | null;
  readBack: string | null;
  check: { version: number; at: string } | null;
};

type RecordEvent = { type: "record"; id: string; clip: Clip };

export type ItemEvent =
  | RecordEvent
  | { type: "re-sign"; clip: Clip }
  | { type: "draft-arrives"; version: number; comparison: DraftComparison }
  | { type: "readback-arrives"; version: number; asset: string }
  | { type: "check"; version: number; at: string }
  | { type: "edit-value"; version: number; draft: DraftReading }
  | { type: "choose-draft"; version: number; model: Model };

export function reduceItem(item: VisitItem, event: ItemEvent): VisitItem;
export function reduceItem(item: VisitItem | undefined, event: RecordEvent): VisitItem;
export function reduceItem(item: VisitItem | undefined, event: ItemEvent): VisitItem | undefined;
export function reduceItem(item: VisitItem | undefined, event: ItemEvent): VisitItem | undefined {
  if (event.type === "record") return item ?? newVersion(event.id, event.clip, 1);
  if (!item) return item;
  const nextVersion = item.currentVersion + 1;
  if (event.type === "re-sign") return newVersion(item.id, event.clip, nextVersion);
  if (event.version !== item.currentVersion) return item;

  switch (event.type) {
    case "draft-arrives": {
      // A partial snapshot must never erase a reading the user already saw.
      const replacesReading = (["glance", "gaze"] as const).some((model) => {
        const previous = item.comparison?.readings[model]?.text;
        return previous?.trim() && event.comparison.readings[model]?.text !== previous;
      });
      if (item.draft || replacesReading) return item;
      return {
        ...item,
        comparison: event.comparison,
        draft: event.comparison.held ? null : event.comparison.readings.glance,
      };
    }
    case "readback-arrives":
      return { ...item, readBack: event.asset };
    case "check":
      return item.draft?.text.trim() ? { ...item, check: { version: event.version, at: event.at } } : item;
    case "edit-value":
      return hasReading(item) ? newVersion(item.id, item.clip, nextVersion, event.draft) : item;
    case "choose-draft": {
      const reading = item.comparison?.readings[event.model];
      return item.comparison?.held && reading?.text.trim()
        ? newVersion(item.id, item.clip, nextVersion, reading)
        : item;
    }
  }
}

function newVersion(id: string, clip: Clip, currentVersion: number, draft: DraftReading | null = null): VisitItem {
  return { id, clip, currentVersion, comparison: null, draft, readBack: null, check: null };
}

function hasReading(item: VisitItem): boolean {
  return Boolean(item.draft?.text.trim() || Object.values(item.comparison?.readings ?? {}).some(({ text }) => text.trim()));
}

type CardItem = { id: string; version: number; text: string; checkedAt: string };

export type CardResult =
  | { ok: true; card: { items: CardItem[]; lines: string[] } }
  | { ok: false; reason: "no-items" | "empty-draft" | "no-checked-items" };

export function buildCard(items: readonly VisitItem[], appointmentDate: string): CardResult {
  if (items.length === 0) return { ok: false, reason: "no-items" };
  if (!items.some(hasReading)) return { ok: false, reason: "empty-draft" };

  const checked: CardItem[] = [];
  for (const { id, currentVersion, draft, check } of items) {
    if (check?.version === currentVersion && draft?.text.trim()) {
      checked.push({ id, version: currentVersion, text: draft.text, checkedAt: check.at });
    }
  }
  if (checked.length === 0) return { ok: false, reason: "no-checked-items" };

  const checkedAt = checked.reduce((latest, entry) =>
    Date.parse(entry.checkedAt) > Date.parse(latest) ? entry.checkedAt : latest, checked[0].checkedAt);
  return {
    ok: true,
    card: {
      items: checked,
      lines: [
        "I need an ASL interpreter",
        `Appointment date: ${appointmentDate}`,
        `Checked at: ${checkedAt}`,
        "AI-drafted, checked by me — not a substitute for an interpreter",
        ...checked.map(({ text }) => text),
      ],
    },
  };
}
