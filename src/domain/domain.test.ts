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

test("fractions and ranges keep their distinct meanings in draft comparisons", () => {
  const glance = draft("Take 1/2 mg daily.");
  expect(compareDrafts({ glance, gaze: draft("Take 1/2 mg daily") }).held).toBe(false);
  expect(compareDrafts({ glance, gaze: draft("Take 1–2 mg daily.") }).reason).toBe("draft-disagreement");
  expect(compareDrafts({ glance, gaze: draft("Take 1-2 mg daily.") }).reason).toBe("draft-disagreement");
  expect(compareDrafts({ glance: draft("Take 1–2 mg daily."), gaze: draft("Take 1 - 2 mg daily.") }).held).toBe(false);
});

test.each([
  ["point five", "0.5"],
  ["five-hundred", "500"],
  ["one and a half", "1.5"],
])("keeps the entire spoken dose %s in its chip", (written, value) => {
  expect(chipValues(`Take ${written} mg.`)).toEqual([{ kind: "number", value, written }]);
});

test.each([
  ["3 o'clock p.m.", "15:00"],
  ["12 o’clock a.m.", "0:00"],
  ["12 o'clock PM", "12:00"],
])("applies the meridiem after %s", (written, value) => {
  expect(chipValues(`At ${written}`)).toEqual([{ kind: "time", value, written }]);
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

test("punctuation-only drafts cannot be chosen, edited, checked or put on the card", () => {
  const held = recognize(record("punctuation"), "...");
  const empty = analyzeDraft("...");
  const legacy = { ...held, draft: empty };
  const usable = recognize(record("words"), "5");
  expect(cardItems([check(usable)])).toEqual([
    { id: "words", version: 1, text: "5", checkedAt: checkTime },
  ]);
  expect(reduceItem(held, { type: "choose-draft", version: 1, model: "glance" })).toBe(held);
  expect(reduceItem(usable, { type: "edit-value", version: 1, draft: empty })).toBe(usable);
  expect(check(legacy)).toBe(legacy);
  expect(buildCard([{ ...legacy, check: { version: 1, at: checkTime } }], appointment)).toEqual({
    ok: false, reason: "empty-draft",
  });
});

test.each(["", "soon", "2026-02-29", "2026-04-31"])("a checked item needs a valid appointment date instead of %j", (date) => {
  const item = check(recognize(record("visit"), "I need help."));
  expect(buildCard([item], date)).toEqual({ ok: false, reason: "no-date", checkedCount: 1 });
  expect(buildCard([item], "2028-02-29").ok).toBe(true);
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

test("card reports the latest check with the latest item first, last, or in the middle", () => {
  const latest = "2026-12-29T14:17:00Z";
  const first = check(recognize(record("first"), "At three o'clock."));
  const second = reduceItem(recognize(record("second"), "Bring the forms."), { type: "check", version: 1, at: latest });
  const third = reduceItem(recognize(record("third"), "I need help."), { type: "check", version: 1, at: "2026-12-29T14:16:00Z" });
  for (const items of [[second, first], [first, second], [first, second, third]]) {
    const result = buildCard(items, appointment);
    expect(result.ok ? result.card.lines[2] : result).toBe(`Checked at: ${latest}`);
  }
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
