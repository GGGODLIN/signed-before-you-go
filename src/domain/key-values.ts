import type { KeyValueChip, KeyValueKind } from "./drafts";

const smallNumbers = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
];
const tens = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const units = smallNumbers.slice(1, 10).join("|");
const separator = "[\\s\\p{Pd}]+";
const underHundred = `(?:${tens.join("|")})(?:${separator}(?:${units}))?|${smallNumbers.join("|")}`;
const underThousand = `(?:${units})${separator}hundred(?:\\s+(?:and\\s+)?(?:${underHundred}))?|${underHundred}`;
const scales = { billion: 1_000_000_000, million: 1_000_000, thousand: 1000 };
const wholeWords = Object.keys(scales).reduceRight((smaller, scale) =>
  `(?:${underThousand})\\s+${scale}(?:\\s+(?:and\\s+)?(?:${smaller}))?|${smaller}`, underThousand);

const months = [
  "jan(?:uary)?", "feb(?:ruary)?", "mar(?:ch)?", "apr(?:il)?", "may", "jun(?:e)?", "jul(?:y)?",
  "aug(?:ust)?", "sep(?:t(?:ember)?)?", "oct(?:ober)?", "nov(?:ember)?", "dec(?:ember)?",
];
const ordinals = [
  "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth",
  "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth", "nineteenth",
];
const ordinalDay = `twenty${separator}(?:${ordinals.slice(0, 9).join("|")})|thirty${separator}first|twentieth|thirtieth|${ordinals.join("|")}`;
const day = `(?:\\d{1,2}(?:st|nd|rd|th)?|${ordinalDay}|${underHundred})`;
const month = `(?:${months.join("|")})\\.?`;
const year = `(?:\\d{4}|(?:${units})\\s+thousand(?:\\s+(?:and\\s+)?(?:${underThousand}))?)`;
const meridiem = "[ap][.\\s]*m\\.?";
const oclock = "o(?:['’]\\s*|\\s+)?clock";
const hour = `(?:\\d{1,2}|${underHundred})`;
const drugs = ["acetaminophen", "albuterol", "amoxicillin", "aspirin", "atorvastatin", "ibuprofen", "insulin", "lisinopril", "metformin", "tylenol"];

function bounded(pattern: string, suffix = ""): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${pattern})(?:(?![\\p{L}\\p{N}_])${suffix})`, "giu");
}

function wordInteger(text: string): number {
  let total = 0;
  let group = 0;
  for (const word of text.toLowerCase().split(/[\s\p{Pd}]+/u)) {
    const scale = scales[word as keyof typeof scales];
    if (scale) {
      total += group * scale;
      group = 0;
    } else if (word === "hundred") {
      group *= 100;
    } else if (word !== "and") {
      const ten = tens.indexOf(word);
      group += ten < 0 ? smallNumbers.indexOf(word) : (ten + 2) * 10;
    }
  }
  return total + group;
}

function normalizeNumber(text: string): string {
  const numeric = /^([+\-−]?)([\d,]*)(?:\.(\d+))?$/.exec(text);
  if (numeric) {
    const [, sign, whole, fraction] = numeric;
    return decimal(whole.replace(/,/g, ""), fraction, sign === "-" || sign === "−");
  }
  const negative = /^minus\s/i.test(text);
  const magnitude = text.replace(/^(?:minus|plus)\s+/i, "").toLowerCase();
  if (magnitude.endsWith(" and a half")) {
    return decimal(String(wordInteger(magnitude.slice(0, -" and a half".length))), "5", negative);
  }
  const [whole, fraction] = magnitude.split(/(?:^|\s+)point\s+/);
  const digits = fraction?.split(/\s+/).map((word) => smallNumbers.indexOf(word)).join("");
  return decimal(whole ? String(wordInteger(whole)) : "0", digits, negative);
}

function decimal(whole: string, fraction: string | undefined, negative: boolean): string {
  const integer = whole.replace(/^0+/, "") || "0";
  const decimals = fraction?.replace(/0+$/, "");
  const magnitude = decimals ? `${integer}.${decimals}` : integer;
  return negative && magnitude !== "0" ? `-${magnitude}` : magnitude;
}

function integer(text: string): number {
  return /^\d/.test(text) ? Number.parseInt(text, 10) : wordInteger(text);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function dateValue(month: number, day: number, year?: number): string | undefined {
  const leap = year === undefined || (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0));
  const limit = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (!limit || day < 1 || day > limit || (year !== undefined && (year < 1 || year > 9999))) return;
  const monthDay = `${pad2(month)}-${pad2(day)}`;
  return year === undefined ? monthDay : `${String(year).padStart(4, "0")}-${monthDay}`;
}

function monthNumber(text: string): number {
  return months.findIndex((pattern) => pattern.slice(0, 3) === text.slice(0, 3).toLowerCase()) + 1;
}

function dayNumber(text: string): number {
  const words = text.toLowerCase().split(/[\s\p{Pd}]+/u);
  const ordinal = ordinals.indexOf(words[words.length - 1]);
  if (ordinal >= 0) return (words.length === 2 ? integer(words[0]) : 0) + ordinal + 1;
  if (text.toLowerCase() === "twentieth") return 20;
  if (text.toLowerCase() === "thirtieth") return 30;
  return integer(text);
}

function clockValue(hour: number, minute: number, meridiem?: string): string | undefined {
  if (minute > 59 || hour > 23 || (meridiem && (hour < 1 || hour > 12))) return;
  const hours = meridiem ? hour % 12 + (meridiem.toLowerCase().startsWith("p") ? 12 : 0) : hour;
  return `${hours}:${pad2(minute)}`;
}

const signedNumeric = "[+\\-−]?(?:(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?|\\.\\d+)";
const beforeUnit = "|(?=(?:mcg|mg|ml|g|l)\\b)";
const spokenDecimal = `point(?:\\s+(?:zero|${units}))+`;

type Matcher = {
  kind: KeyValueKind;
  pattern: RegExp;
  value: (match: RegExpMatchArray) => string | undefined;
};

const matchers: readonly Matcher[] = [
  {
    kind: "date",
    pattern: bounded("(\\d{4})\\s*-\\s*(\\d{1,2})\\s*-\\s*(\\d{1,2})"),
    value: ([, y, m, d]) => dateValue(Number(m), Number(d), Number(y)),
  },
  {
    kind: "date",
    pattern: bounded("(\\d{1,2})\\s*/\\s*(\\d{1,2})\\s*/\\s*(\\d{4})"),
    value: ([, m, d, y]) => dateValue(Number(m), Number(d), Number(y)),
  },
  {
    kind: "date",
    pattern: bounded(`(${month})\\s+(${day})(?:(?:,\\s*|\\s+)(${year}))?`),
    value: ([, m, d, y]) => dateValue(monthNumber(m), dayNumber(d), y === undefined ? undefined : integer(y)),
  },
  {
    kind: "date",
    pattern: bounded(`(?:the\\s+)?(${day})\\s+(?:of\\s+)?(${month})(?:(?:,\\s*|\\s+)(${year}))?`),
    value: ([, d, m, y]) => dateValue(monthNumber(m), dayNumber(d), y === undefined ? undefined : integer(y)),
  },
  {
    kind: "time",
    pattern: bounded(`(${hour})\\s*:\\s*(\\d{2})(?:\\s*(${meridiem}))?`),
    value: ([, h, m, period]) => clockValue(integer(h), Number(m), period),
  },
  {
    kind: "time",
    pattern: bounded(`(${hour})\\s+(zero|oh|(?:${underHundred}))(?:\\s+(${units}))?\\s*(${meridiem})`),
    value: ([, h, m, unit, period]) => clockValue(integer(h), (m.toLowerCase() === "oh" ? 0 : integer(m)) + (unit ? integer(unit) : 0), period),
  },
  {
    kind: "time",
    pattern: bounded(`(${hour})(?:\\s+${oclock}(?:\\s+(${meridiem}))?|\\s*(${meridiem}))`),
    value: ([, h, afterOclock, period]) => clockValue(integer(h), 0, afterOclock ?? period),
  },
  {
    kind: "time",
    pattern: bounded("noon|midnight"),
    value: ([text]) => text.toLowerCase() === "noon" ? "12:00" : "0:00",
  },
  {
    kind: "drug",
    pattern: bounded(drugs.join("|")),
    value: ([text]) => text.toLowerCase(),
  },
  {
    kind: "number",
    pattern: bounded(`(${signedNumeric})\\s*([/⁄\\p{Pd}−])\\s*(${signedNumeric})`, beforeUnit),
    value: ([, first, join, second]) =>
      `${normalizeNumber(first)}${join === "/" || join === "⁄" ? "/" : "–"}${normalizeNumber(second)}`,
  },
  {
    kind: "number",
    pattern: bounded(signedNumeric, beforeUnit),
    value: ([text]) => normalizeNumber(text),
  },
  {
    kind: "number",
    pattern: bounded(`(?:(?:minus|plus)\\s+)?(?:(?:${wholeWords})(?:\\s+(?:${spokenDecimal}|and a half))?|${spokenDecimal})`),
    value: ([text]) => normalizeNumber(text),
  },
];

export function extractKeyValues(text: string): KeyValueChip[] {
  const candidates: KeyValueChip[] = [];
  for (const { kind, pattern, value } of matchers) {
    for (const match of text.matchAll(pattern)) {
      const normalized = value(match);
      if (normalized !== undefined && match.index !== undefined) {
        candidates.push({ kind, value: normalized, start: match.index, end: match.index + match[0].length });
      }
    }
  }

  // A date or time owns its numeric components, and longer forms win at the same offset.
  candidates.sort((left, right) => left.start - right.start || right.end - left.end);
  const chips: KeyValueChip[] = [];
  let end = 0;
  for (const candidate of candidates) {
    if (candidate.start < end) continue;
    chips.push(candidate);
    end = candidate.end;
  }
  return chips;
}
