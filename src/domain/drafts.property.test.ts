import fc from "fast-check";
import { expect, test } from "vitest";
import { analyzeDraft, compareDrafts, type KeyValueChip, type KeyValueKind } from "./drafts";

type ExpectedChip = Pick<KeyValueChip, "kind" | "value">;
type Insertion = { value: string; first: string; alternate: string; different: string };
type Pair = { first: string; second: string; held: boolean };

const units = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const medicines = ["aspirin", "ibuprofen", "insulin", "metformin", "amoxicillin"];
const months = ["January", "February", "March", "April"];

const values: Record<KeyValueKind, fc.Arbitrary<Insertion>> = {
  number: fc.integer({ min: 0, max: 12 }).map((n) => ({ value: String(n), first: String(n), alternate: units[n], different: String(n + 1) })),
  time: fc.integer({ min: 1, max: 12 }).map((n) => ({
    value: `${n === 12 ? 12 : n + 12}:00`, first: `${n} p.m.`, alternate: `${units[n]} PM`, different: `${n} AM`,
  })),
  date: fc.tuple(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 12 }), fc.constantFrom(2026, 2027)).map(([m, d, y]) => ({
    value: `${y}-0${m}-${d < 10 ? "0" : ""}${d}`,
    first: `${m}/${d}/${y}`, alternate: `${months[m - 1]} ${units[d]}, ${y}`, different: `${m}/${d + 1}/${y}`,
  })),
  drug: fc.integer({ min: 0, max: medicines.length - 1 }).map((i) => ({
    value: medicines[i], first: medicines[i], alternate: medicines[i].toUpperCase(), different: medicines[(i + 1) % medicines.length],
  })),
};

const otherCategoryText: Record<KeyValueKind, string> = {
  number: "I can come at 3 p.m.",
  time: "Please bring 3 forms.",
  date: "I take aspirin.",
  drug: "My appointment is on March 5, 2027.",
};
const templates = fc.constantFrom("Please note", "Can you confirm", "My interpreter wrote", "The note says");

function p1(expected: ExpectedChip, chips: readonly ExpectedChip[]): boolean {
  return chips.some(({ kind, value }) => kind === expected.kind && value === expected.value);
}

function p2(category: KeyValueKind, chips: readonly ExpectedChip[]): boolean {
  return chips.every(({ kind }) => kind !== category);
}

function p3(pair: Pair, observed: boolean): boolean {
  return observed === pair.held;
}

function checkProperty<T>(invariant: string, category: KeyValueKind, seed: number, property: fc.IProperty<[T]>) {
  const result = fc.check(property, { seed, numRuns: 120 });
  const receipt = JSON.stringify({ invariant, category, seed: result.seed, cases: result.numRuns });
  if (result.failed) {
    // Inputs are the concrete post-generator arguments, so this output is usable without the RNG.
    throw new Error(`${receipt}\n${JSON.stringify({ path: result.counterexamplePath, replay: result.counterexample })}`);
  }
  console.log(receipt);
}

for (const [index, category] of (Object.keys(values) as KeyValueKind[]).entries()) {
  test(`P1: a ${category} chip matches the inserted value in both forms`, () => {
    const cases = fc.tuple(values[category], templates).map(([value, prefix]) => ({
      texts: [`${prefix} ${value.first}.`, `${prefix} ${value.alternate}.`],
      expected: { kind: category, value: value.value },
    }));
    checkProperty("P1", category, 20261220 + index, fc.property(cases, ({ texts, expected }) =>
      texts.every((text) => p1(expected, analyzeDraft(text).chips))));
  });

  test(`P2: a sentence without an inserted ${category} has no chip of that kind`, () => {
    const cases = fc.tuple(templates, fc.boolean()).map(([prefix, useOtherCategory]) =>
      `${prefix} what I wrote. ${useOtherCategory ? otherCategoryText[category] : "I need an interpreter."}`);
    checkProperty("P2", category, 20261230 + index, fc.property(cases, (text) => p2(category, analyzeDraft(text).chips)));
  });

  test(`P3: formatting agrees, a different ${category} is held`, () => {
    const cases = fc.tuple(values[category], templates).map(([value, prefix]): Pair[] => {
      const first = `${prefix} ${value.first}.`;
      return [
        { first, second: first.toUpperCase(), held: false },
        { first, second: `${prefix}: (${value.first})!`, held: false },
        { first, second: `\t${first.replaceAll(" ", "  \n")}  `, held: false },
        { first, second: `${prefix} ${value.alternate}.`, held: false },
        { first, second: `${prefix} ${value.different}.`, held: true },
      ];
    });
    checkProperty("P3", category, 20261240 + index, fc.property(cases, (pairs) => pairs.every((pair) =>
      p3(pair, compareDrafts({ glance: { status: "ready", text: pair.first }, gaze: { status: "ready", text: pair.second } }).held))));
  });
}

test("P1 calibration rejects a chip with the wrong normalized value", () => {
  const expected: ExpectedChip = { kind: "time", value: "15:00" };
  expect(p1(expected, [{ kind: "time", value: "15:00" }])).toBe(true);
  expect(p1(expected, [{ kind: "time", value: "14:00" }])).toBe(false);
});

test("P2 calibration rejects an unexpected chip of the queried category", () => {
  expect(p2("number", [{ kind: "time", value: "15:00" }])).toBe(true);
  expect(p2("number", [{ kind: "number", value: "3" }])).toBe(false);
});

test("P3 calibration rejects false disagreement and false agreement independently", () => {
  const first = "At three o'clock.";
  const same = { first, second: "At 3 o'clock.", held: false };
  const changed = { first, second: "At 2 o'clock.", held: true };
  expect(p3(same, false)).toBe(true);
  expect(p3(same, true)).toBe(false);
  expect(p3(changed, true)).toBe(true);
  expect(p3(changed, false)).toBe(false);
});
