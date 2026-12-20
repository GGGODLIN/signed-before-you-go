import { expect, test } from "vitest";
import { checkClipCount, checkClipDuration, checkReadBackVersion } from "./caps";
import { analyzeDraft, compareDrafts, type ModelDraft } from "./drafts";
import { buildCard, reduceItem, type VisitItem } from "./items";

const appointment = "2026-12-30";
const checkTime = "2026-12-29T14:15:00Z";
const draft = (text: string): ModelDraft => ({ status: "ready", text });

function record(id: string) {
  return reduceItem(undefined, { type: "record", id, clip: { id: `${id}-clip`, durationSeconds: 3.3 } });
}

function recognize(item: VisitItem, text: string, version = item.currentVersion) {
  return reduceItem(item, {
    type: "draft-arrives",
    version,
    comparison: compareDrafts({ glance: draft(text), gaze: draft(text) }),
  });
}

function check(item: VisitItem, version = item.currentVersion) {
  return reduceItem(item, { type: "check", version, at: checkTime });
}

function cardItems(items: VisitItem[]) {
  const result = buildCard(items, appointment);
  return result.ok ? result.card.items : [];
}

function chipValues(text: string) {
  return analyzeDraft(text).chips.map(({ kind, value, start, end }) => ({ kind, value, written: text.slice(start, end) }));
}

test("only the current version accepts recognition, read-back and check results", () => {
  const first = record("visit");
  const firstAccepted = recognize(first, "I need help.");
  expect(firstAccepted.draft?.text).toBe("I need help.");
  const edited = reduceItem(firstAccepted, { type: "edit-value", version: 1, draft: analyzeDraft("I need an interpreter.") });
  expect(edited.currentVersion).toBe(2);

  expect(recognize(edited, "Overwritten", 1)).toBe(edited);
  expect(check(edited, 1)).toBe(edited);
  expect(reduceItem(edited, { type: "readback-arrives", version: 1, asset: "old-video" })).toBe(edited);
  expect(check(edited).check).toEqual({ version: 2, at: checkTime });
  expect(reduceItem(edited, { type: "readback-arrives", version: 2, asset: "new-video" }).readBack).toBe("new-video");
});

test("only currently checked items reach the card, including after an edit and a new check", () => {
  const first = check(recognize(record("first"), "At 2 o'clock."));
  const second = check(recognize(record("second"), "Please speak to my interpreter."));
  const unchecked = recognize(record("third"), "Where do I go?");
  const expectedFirst = { id: "first", version: 1, text: "At 2 o'clock.", checkedAt: checkTime };
  const expectedSecond = { id: "second", version: 1, text: "Please speak to my interpreter.", checkedAt: checkTime };
  expect(cardItems([first, second, unchecked])).toEqual([expectedFirst, expectedSecond]);

  const edited = reduceItem(first, { type: "edit-value", version: 1, draft: analyzeDraft("At 3 o'clock.") });
  expect(cardItems([edited, second, unchecked])).toEqual([expectedSecond]);
  expect(cardItems([check(edited), second, unchecked])).toEqual([
    { ...expectedFirst, version: 2, text: "At 3 o'clock." },
    expectedSecond,
  ]);
});

test("equivalent clock forms agree and a changed hour is held with both readings", () => {
  const glance = draft("At three o'clock.");
  expect(compareDrafts({ glance, gaze: draft("  AT 3 O’CLOCK! ") })).toMatchObject({ held: false, reason: null });
  const comparison = compareDrafts({ glance, gaze: draft("At 2 o'clock.") });
  expect(comparison).toMatchObject({
    ruleVersion: 1,
    held: true,
    reason: "draft-disagreement",
    readings: { glance: { text: "At three o'clock." }, gaze: { text: "At 2 o'clock." } },
  });
  const held = reduceItem(record("appointment"), { type: "draft-arrives", version: 1, comparison });
  expect(check(held)).toBe(held);
  const chosen = reduceItem(held, { type: "choose-draft", version: 1, model: "glance" });
  expect(cardItems([check(chosen)])).toEqual([
    { id: "appointment", version: 2, text: "At three o'clock.", checkedAt: checkTime },
  ]);
});

test("a missing or failed second model holds the usable reading with a reason", () => {
  const glance = draft("At three o'clock.");
  const expected = { ruleVersion: 1, held: true, readings: { glance: { text: "At three o'clock." } } };
  expect(compareDrafts({ glance })).toMatchObject({ ...expected, reason: "model-missing" });
  expect(compareDrafts({ glance, gaze: { status: "failed" } })).toMatchObject({ ...expected, reason: "model-failed" });
});

test("values are surfaced as ordered chips with normalized values and editable source spans", () => {
  expect(chipValues("Take three aspirin at 3 p.m. on March 5, 2027 and bring 2 forms.")).toEqual([
    { kind: "number", value: "3", written: "three" },
    { kind: "drug", value: "aspirin", written: "aspirin" },
    { kind: "time", value: "15:00", written: "3 p.m." },
    { kind: "date", value: "2027-03-05", written: "March 5, 2027" },
    { kind: "number", value: "2", written: "2" },
  ]);
});

test("a date without a year and a following dose remain separate values", () => {
  expect(chipValues("On March fifth, three aspirin are listed.")).toEqual([
    { kind: "date", value: "03-05", written: "March fifth" },
    { kind: "number", value: "3", written: "three" },
    { kind: "drug", value: "aspirin", written: "aspirin" },
  ]);
});

test("whitespace around numeric date separators does not create a disagreement", () => {
  const glance = draft("My appointment is 3/5/2027.");
  expect(compareDrafts({ glance, gaze: draft("My appointment is 3 / 5 / 2027.") })).toMatchObject({
    held: false,
    reason: null,
  });
  expect(compareDrafts({ glance, gaze: draft("My appointment is 3 / 6 / 2027.") })).toMatchObject({
    held: true,
    reason: "draft-disagreement",
  });
});

test.each([
  ["Hello, how are you? The train station?", []],
  ["My doctor's appointment is at 2 o'clock, so I need an interpreter.", [{ kind: "time", value: "2:00", written: "2 o'clock" }]],
  ["The pharmacy closes at 9 p.m. tonight.", [{ kind: "time", value: "21:00", written: "9 p.m." }]],
])("extracts values from probe draft %j", (text, expected) => {
  expect(chipValues(text)).toEqual(expected);
});

test("empty drafts, an empty run, and unchecked drafts produce specific no-card reasons", () => {
  const item = record("visit");
  expect(buildCard([], appointment)).toEqual({ ok: false, reason: "no-items" });
  expect(buildCard([check(recognize(item, " \t"))], appointment)).toEqual({ ok: false, reason: "empty-draft" });
  expect(buildCard([recognize(item, "I need help.")], appointment)).toEqual({ ok: false, reason: "no-checked-items" });
  expect(cardItems([check(recognize(item, "I need help."))])).toEqual([
    { id: "visit", version: 1, text: "I need help.", checkedAt: checkTime },
  ]);
});

test("card opens with the interpreter request, date, last check time and draft notice", () => {
  const latest = "2026-12-29T14:16:00Z";
  const first = check(recognize(record("first"), "At three o'clock."));
  const second = reduceItem(recognize(record("second"), "Bring the forms."), { type: "check", version: 1, at: latest });
  const result = buildCard([second, first], appointment);
  expect(result.ok ? result.card.lines : result).toEqual([
    "I need an ASL interpreter",
    "Appointment date: 2026-12-30",
    "Checked at: 2026-12-29T14:16:00Z",
    "AI-drafted, checked by me — not a substitute for an interpreter",
    "Bring the forms.",
    "At three o'clock.",
  ]);
});

test("duration cap accepts 9.9 and 10 seconds and rejects 10.1 seconds", () => {
  expect(checkClipDuration(9.9)).toEqual({ ok: true });
  expect(checkClipDuration(10)).toEqual({ ok: true });
  expect(checkClipDuration(10.1)).toEqual({ ok: false, reason: "clip-too-long" });
});

test("clip count cap accepts three clips and rejects the fourth", () => {
  expect(checkClipCount(3)).toEqual({ ok: true });
  expect(checkClipCount(4)).toEqual({ ok: false, reason: "too-many-clips" });
});

test("read-back cap accepts the current version and rejects an older version", () => {
  expect(checkReadBackVersion(2, 2)).toEqual({ ok: true });
  expect(checkReadBackVersion(1, 2)).toEqual({ ok: false, reason: "version-mismatch" });
});
