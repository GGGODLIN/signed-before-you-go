import { expect, test } from "vitest";
import { analyzeDraft, compareDrafts, type Model, type ModelDraft } from "./drafts";
import { buildCard, reduceItem, type ItemEvent, type VisitItem } from "./items";

const ids = ["first", "second"] as const;
const checkedAt = "2026-12-29T14:15:00Z";
const recognizedText = ["My appointment is at 2 o'clock.", "I take 2 pills."];
const editedText = ["My appointment is at 3 o'clock.", "I take 3 pills."];

// Expected version history is driven by the input events, independently of the reducer's state.
type ExpectedItem = { version: number; heard: Model[]; edited: boolean; checked: boolean };
type ModelEvent =
  | { type: "record" | "re-sign" }
  | { type: "draft-arrives"; version: number; model: Model }
  | { type: "readback-arrives" | "check" | "edit-value"; version: number };

type Node = {
  actual: (VisitItem | undefined)[];
  expected: (ExpectedItem | undefined)[];
  paths: number;
  example: string[];
};

function fresh(version: number, edited = false): ExpectedItem {
  return { version, heard: [], edited, checked: false };
}

function eventOptions(item: ExpectedItem | undefined): ModelEvent[] {
  const options: ModelEvent[] = [{ type: "record" }, { type: "re-sign" }];
  for (let version = 1; version <= (item?.version ?? 1); version++) {
    options.push(
      { type: "draft-arrives", version, model: "glance" },
      { type: "draft-arrives", version, model: "gaze" },
      { type: "readback-arrives", version },
      { type: "check", version },
      { type: "edit-value", version },
    );
  }
  return options;
}

function expectedStep(item: ExpectedItem | undefined, event: ModelEvent): ExpectedItem | undefined {
  if (event.type === "record") return item ?? fresh(1);
  if (!item) return item;
  if (event.type === "re-sign") return fresh(item.version + 1);
  if (!("version" in event) || event.version < item.version) return item;
  if (event.type === "draft-arrives" && !item.edited && !item.heard.includes(event.model)) {
    return { ...item, heard: [...item.heard, event.model].sort() };
  }
  if (event.type === "check" && (item.edited || item.heard.length === 2)) return { ...item, checked: true };
  if (event.type === "edit-value" && (item.edited || item.heard.length > 0)) return fresh(item.version + 1, true);
  return item;
}

function toReducerEvent(event: ModelEvent, index: number, item: ExpectedItem | undefined): ItemEvent {
  const id = ids[index];
  const durationSeconds = 3.3;
  switch (event.type) {
    case "record":
      return { type: "record", id, clip: { id: `${id}-1`, durationSeconds } };
    case "re-sign":
      return { type: "re-sign", clip: { id: `${id}-${(item?.version ?? 0) + 1}`, durationSeconds } };
    case "draft-arrives": {
      const drafts: Partial<Record<Model, ModelDraft>> = {};
      for (const model of [...(item?.heard ?? []), event.model]) drafts[model] = { status: "ready", text: recognizedText[index] };
      return { type: "draft-arrives", version: event.version, comparison: compareDrafts(drafts) };
    }
    case "readback-arrives":
      return { ...event, type: "readback-arrives", asset: `${id}-read-back-${event.version}` };
    case "check":
      return { ...event, type: "check", at: checkedAt };
    case "edit-value":
      return { ...event, type: "edit-value", draft: analyzeDraft(editedText[index]) };
  }
}

function assertStep(node: Node) {
  const projection = node.expected.flatMap((item, index) => item?.checked ? [{
    id: ids[index],
    version: item.version,
    text: item.edited ? editedText[index] : recognizedText[index],
    checkedAt,
  }] : []);
  const result = buildCard(node.actual.filter((item) => item !== undefined), "2026-12-30");
  const actual = result.ok ? result.card.items : [];
  if (JSON.stringify(actual) !== JSON.stringify(projection)) {
    expect(actual, node.example.join(" → ")).toEqual(projection);
  }
  const expectedVersions = node.expected.map((item) => item?.version);
  const actualVersions = node.actual.map((item) => item?.currentVersion);
  if (JSON.stringify(actualVersions) !== JSON.stringify(expectedVersions)) {
    expect(actualVersions, node.example.join(" → ")).toEqual(expectedVersions);
  }
}

test("R1: two items preserve version binding and card membership at each step through depth six", () => {
  let frontier: Node[] = [{ actual: [undefined, undefined], expected: [undefined, undefined], paths: 1, example: [] }];
  const sequencesByDepth = [1];
  let transitions = 0;
  let staleResults = 0;
  let cards = 0;
  for (let depth = 1; depth <= 6; depth++) {
    const next = new Map<string, Node>();
    let paths = 0;
    for (const node of frontier) {
      for (const [index, id] of ids.entries()) {
        for (const event of eventOptions(node.expected[index])) {
          const before = node.actual[index];
          const after = reduceItem(before, toReducerEvent(event, index, node.expected[index]));
          const label = `${id} ${event.type}${"model" in event ? `(${event.model})` : ""}${"version" in event ? ` v${event.version}` : ""}`;
          const example = [...node.example, label];
          if ("version" in event && before && event.version < before.currentVersion) {
            staleResults++;
            if (after !== before) expect(after, example.join(" → ")).toBe(before);
          }
          const actual = [...node.actual];
          actual[index] = after;
          const expected = [...node.expected];
          expected[index] = expectedStep(expected[index], event);
          const successor = { actual, expected, example, paths: node.paths };
          assertStep(successor);
          if (expected.some((item) => item?.checked)) cards++;
          transitions++;
          paths += node.paths;

          // Identical pairs of real and expected state have the same suffixes. Keep their path multiplicity.
          const key = JSON.stringify([actual, expected]);
          const seen = next.get(key);
          if (seen) seen.paths += node.paths;
          else next.set(key, successor);
        }
      }
    }
    frontier = [...next.values()];
    sequencesByDepth.push(paths);
  }
  expect(staleResults).toBeGreaterThan(0);
  expect(cards).toBeGreaterThan(0);
  const sequences = sequencesByDepth.reduce((total, count) => total + count, 0);
  console.log(JSON.stringify({ invariant: "R1", sequences, sequencesByDepth, transitions, staleResults, cards }));
});
