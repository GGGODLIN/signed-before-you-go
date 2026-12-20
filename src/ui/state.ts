import type { Cleanup, ReadBackResult, RecogniseResult, RouteError, SampleId } from "../domain/api";
import { isUsableDraft, type DraftReading, type Model } from "../domain/drafts";
import { MAX_RUN_CLIPS } from "../domain/caps";
import { reduceItem, type Clip, type VisitItem } from "../domain/items";
import { sampleById } from "../samples/catalog";
import { replays } from "../samples/replays";

export type Receipt = { model: string; jobId: string | null };

export type Origin =
  | { kind: "live"; models: Record<Model, Receipt> }
  | { kind: "replay"; reason: string; recordedOn: string; models: Record<Model, Receipt> };

// How the user got from the recognised readings to the current version.
export type Basis = { chosen: Model | null; edited: boolean };

export type Problem = { what: "Live recognition" | "Avatar read-back"; reason: string; detail: string; action: RouteError["action"] };

export type ReadBackState =
  | { version: number; status: "signing"; readings: readonly Model[] }
  | { version: number; status: "ready"; model: string; generationId: string; expiresAt: number; readings?: readonly Model[] }
  | { version: number; status: "failed"; problem: Problem };

// A clip the user recorded with their own camera; the video itself stays in memory only.
export type Recording = { number: number; mimeType: string };

export type Entry = {
  item: VisitItem;
  sampleId: SampleId | null;
  recording: Recording | null;
  origin: Origin | null;
  basis: Basis;
  recognising: number | null;
  problem: { version: number; value: Problem } | null;
  readBack: ReadBackState | null;
  cleanup?: Cleanup;
};

export type View = "home" | "record" | "items" | "card";

export type AppState = {
  schema: 1;
  view: View;
  appointmentDate: string;
  clipCount: number;
  entries: Entry[];
};

export type Outcome<Result> = { kind: "result"; result: Result } | { kind: "unreachable"; status: number | null };

export type ChipSource = "draft" | Model;

export type Action =
  | { type: "start-recording-run" }
  | { type: "start-clip" }
  | { type: "start-sample"; ids: readonly { itemId: string; sampleId: SampleId }[] }
  | { type: "add-recording"; itemId: string; clip: Clip; mimeType: string }
  | { type: "re-record"; itemId: string; clip: Clip; mimeType: string }
  | { type: "recognition-settled"; itemId: string; version: number; outcome: Outcome<RecogniseResult> }
  | { type: "send-again"; itemId: string }
  | { type: "skip"; itemId: string }
  | { type: "choose"; itemId: string; model: Model }
  | { type: "edit-chip"; itemId: string; source: ChipSource; index: number; value: string }
  | { type: "check"; itemId: string; at: string }
  | { type: "readback-started"; itemId: string; version: number; readings: readonly Model[] }
  | { type: "readback-settled"; itemId: string; version: number; outcome: Outcome<ReadBackResult> }
  | { type: "readback-expired"; itemId: string; version: number }
  | { type: "set-date"; date: string }
  | { type: "show"; view: View }
  | { type: "reset"; date: string };

export function initialState(appointmentDate: string): AppState {
  return { schema: 1, view: "home", appointmentDate, clipCount: 0, entries: [] };
}

const fresh: Basis = { chosen: null, edited: false };

const reasons: Partial<Record<RouteError["code"], string>> = {
  "quota-exceeded": "quota used up",
  "insufficient-credits": "no API credit left",
  "rate-limited": "too many requests right now",
  "provider-unavailable": "Sign-Speak could not be reached",
  timeout: "it took too long",
  "missing-pool-key": "the service key is missing",
  "job-failed": "the recognition job failed",
  "upstream-shape": "Sign-Speak sent an unexpected reply",
  "upstream-rejected": "Sign-Speak rejected the request",
  "unsupported-media": "the clip format is not supported",
  "no-signing-recognised": "no signing was recognised",
  "clip-too-large": "the clip is too large",
  "read-back-too-long": "the English text is too long to sign back",
  "request-too-large": "the read-back request is too large",
};

export function describeError(error: RouteError): { reason: string; detail: string } {
  const upstream = [error.upstreamStatus === null ? null : `upstream ${error.upstreamStatus}`, error.upstreamCode]
    .filter(Boolean).join(" ");
  return {
    reason: reasons[error.code] ?? `the request was not accepted`,
    detail: [error.code, upstream].filter(Boolean).join(" · "),
  };
}

function unreachable(status: number | null): { reason: string; detail: string } {
  if (status === null) return { reason: "no connection to this service", detail: "network error" };
  // The host refuses bodies over 4.5 MB with its own non-JSON 413 page.
  if (status === 413) return { reason: "the clip is too large to send", detail: "HTTP 413" };
  return { reason: "this service did not answer properly", detail: `HTTP ${status}` };
}

function problemFor(what: Problem["what"], outcome: Outcome<RecogniseResult | ReadBackResult>): Problem {
  if (outcome.kind === "unreachable") return { what, ...unreachable(outcome.status), action: "record-again" };
  const error = outcome.result.ok ? null : outcome.result.error;
  if (!error) return { what, reason: "unknown", detail: "", action: "skip" };
  const details = describeError(error);
  const reason = what === "Avatar read-back" && error.code === "job-failed" ? "the avatar generation failed" : details.reason;
  return { what, ...details, reason, action: error.action };
}

function update(state: AppState, itemId: string, change: (entry: Entry) => Entry): AppState {
  const entries = state.entries.map((entry) => entry.item.id === itemId ? change(entry) : entry);
  return entries.some((entry, index) => entry !== state.entries[index]) ? { ...state, entries } : state;
}

export function editReading(reading: DraftReading, index: number, value: string): DraftReading {
  const chip = reading.chips[index];
  if (!chip) return reading;
  const shift = value.length - (chip.end - chip.start);
  return {
    text: reading.text.slice(0, chip.start) + value + reading.text.slice(chip.end),
    chips: reading.chips.map((other, position) => {
      if (position < index) return other;
      if (position === index) return { ...other, value, end: other.start + value.length };
      return { ...other, start: other.start + shift, end: other.end + shift };
    }),
  };
}

function settleRecognition(entry: Entry, version: number, outcome: Outcome<RecogniseResult>): Entry {
  const { item } = entry;
  if (version !== item.currentVersion) return entry;
  const done = {
    recognising: entry.recognising === version ? null : entry.recognising,
    cleanup: outcome.kind === "result" ? outcome.result.cleanup : entry.cleanup,
  };
  if (outcome.kind === "result" && outcome.result.ok) {
    const next = reduceItem(item, { type: "draft-arrives", version, comparison: outcome.result.comparison });
    if (next === item) return entry;
    return { ...entry, ...done, item: next, origin: { kind: "live", models: outcome.result.models }, basis: fresh, problem: null };
  }

  const problem = problemFor("Live recognition", outcome);
  if (!entry.sampleId) {
    // Own recordings have no saved run; a reading that did come back is still shown, held with the reason.
    const partial = outcome.kind === "result" && !outcome.result.ok ? outcome.result.comparison : null;
    const next = partial ? reduceItem(item, { type: "draft-arrives", version, comparison: partial }) : item;
    const origin = next === item || outcome.kind !== "result" ? entry.origin : { kind: "live" as const, models: outcome.result.models };
    return { ...entry, ...done, item: next, origin, basis: next === item ? entry.basis : fresh, problem: { version, value: problem } };
  }

  // Live recognition failed for a bundled sample: show the saved real run instead, with the reason.
  const replay = replays[entry.sampleId];
  const next = reduceItem(item, { type: "draft-arrives", version, comparison: replay.comparison });
  return {
    ...entry,
    ...done,
    item: next,
    origin: next === item ? entry.origin : {
      kind: "replay", reason: `live recognition unavailable: ${problem.reason} (${problem.detail})`,
      recordedOn: replay.recordedOn, models: replay.models,
    },
    basis: next === item ? entry.basis : fresh,
    problem: { version, value: problem },
  };
}

function newVersion(entry: Entry, item: VisitItem, basis: Basis): Entry {
  return item === entry.item ? entry : { ...entry, item, basis, readBack: null, problem: null };
}

export function reduceApp(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "start-recording-run":
      return { ...state, view: "record", entries: [], clipCount: 0 };
    case "start-clip":
      return state.clipCount < MAX_RUN_CLIPS ? { ...state, clipCount: state.clipCount + 1 } : state;
    case "start-sample": {
      const entries = action.ids.map(({ itemId, sampleId }) => ({
        item: reduceItem(undefined, {
          type: "record", id: itemId, clip: { id: sampleId, durationSeconds: sampleById(sampleId).durationSeconds },
        }),
        sampleId,
        recording: null,
        origin: null,
        basis: fresh,
        recognising: 1,
        problem: null,
        readBack: null,
      }));
      return { ...state, view: "items", entries, clipCount: 0 };
    }
    case "add-recording": {
      const number = state.clipCount;
      if (number === 0 || state.entries.some(({ recording }) => recording?.number === number)) return state;
      const entry: Entry = {
        item: reduceItem(undefined, { type: "record", id: action.itemId, clip: action.clip }),
        sampleId: null,
        recording: { number, mimeType: action.mimeType },
        origin: null,
        basis: fresh,
        recognising: 1,
        problem: null,
        readBack: null,
      };
      return { ...state, entries: [...state.entries, entry] };
    }
    case "re-record":
      return update(state, action.itemId, (entry) => {
        if (!entry.recording) return entry;
        const item = reduceItem(entry.item, { type: "re-sign", clip: action.clip });
        return {
          ...entry, item, recording: { ...entry.recording, mimeType: action.mimeType },
          origin: null, basis: fresh, recognising: item.currentVersion, problem: null, readBack: null, cleanup: undefined,
        };
      });
    case "recognition-settled":
      return update(state, action.itemId, (entry) => settleRecognition(entry, action.version, action.outcome));
    case "send-again":
      return update(state, action.itemId, (entry) => {
        const item = reduceItem(entry.item, { type: "re-sign", clip: entry.item.clip });
        return { ...entry, item, origin: null, basis: fresh, recognising: item.currentVersion, problem: null, readBack: null };
      });
    case "skip": {
      const entries = state.entries.filter((entry) => entry.item.id !== action.itemId);
      return { ...state, entries, view: entries.length ? state.view : "home" };
    }
    case "choose":
      return update(state, action.itemId, (entry) => newVersion(entry,
        reduceItem(entry.item, { type: "choose-draft", version: entry.item.currentVersion, model: action.model }),
        { chosen: action.model, edited: false }));
    case "edit-chip":
      return update(state, action.itemId, (entry) => {
        const { item } = entry;
        const reading = action.source === "draft" ? item.draft : item.comparison?.readings[action.source];
        const value = action.value.trim();
        if (!reading || !value) return entry;
        const draft = editReading(reading, action.index, value);
        const chosen = action.source === "draft" ? entry.basis.chosen : action.source;
        return newVersion(entry, reduceItem(item, { type: "edit-value", version: item.currentVersion, draft }), { chosen, edited: true });
      });
    case "check":
      return update(state, action.itemId, (entry) => {
        const item = reduceItem(entry.item, { type: "check", version: entry.item.currentVersion, at: action.at });
        return item === entry.item ? entry : { ...entry, item };
      });
    case "readback-started":
      return update(state, action.itemId, (entry) => action.version === entry.item.currentVersion
        ? { ...entry, readBack: { version: action.version, status: "signing", readings: action.readings } }
        : entry);
    case "readback-settled":
      return update(state, action.itemId, (entry) => {
        const { outcome, version } = action;
        if (version !== entry.item.currentVersion) return entry;
        if (outcome.kind === "result" && outcome.result.ok) {
          const { url, model, generationId, expiresAt } = outcome.result;
          const item = reduceItem(entry.item, { type: "readback-arrives", version, asset: url });
          const readings = entry.readBack?.status === "signing" ? entry.readBack.readings : undefined;
          return item === entry.item ? entry : { ...entry, item, readBack: { version, status: "ready", model, generationId, expiresAt, readings } };
        }
        return { ...entry, readBack: { version, status: "failed", problem: problemFor("Avatar read-back", outcome) } };
      });
    case "readback-expired":
      return update(state, action.itemId, (entry) => action.version === entry.item.currentVersion && entry.item.readBack
        ? { ...entry, item: { ...entry.item, readBack: null }, readBack: null }
        : entry);
    case "set-date":
      return { ...state, appointmentDate: action.date };
    case "show":
      return { ...state, view: action.view };
    case "reset":
      return initialState(action.date);
  }
}

// ID 8: automatic read-back when the current version has key values or a model disagreement.
export function wantsAutoReadBack(entry: Entry): boolean {
  const { item } = entry;
  if (item.readBack || entry.readBack?.version === item.currentVersion) return false;
  if (item.draft) return item.draft.chips.length > 0;
  return Boolean(item.comparison?.held && readBackPlan(entry));
}

const readingOrder = ["glance", "gaze"] as const;

export function availableReadings(entry: Entry) {
  return readingOrder.flatMap((model) => {
    const reading = entry.item.comparison?.readings[model];
    return reading && isUsableDraft(reading.text) ? [{ model, reading }] : [];
  });
}

export function readBackPlan(entry: Entry): { text: string; readings: readonly Model[] } | null {
  if (isUsableDraft(entry.item.draft?.text)) {
    return { text: entry.item.draft.text, readings: [entry.basis.chosen ?? "glance"] };
  }
  const [first, second] = availableReadings(entry);
  if (!first) return null;
  const text = second
    ? `First reading: ${first.reading.text.trim()} Second reading: ${second.reading.text.trim()}`
    : first.reading.text.trim();
  return { text, readings: second ? [first.model, second.model] : [first.model] };
}

// A reload drops requests that were in flight; the entry then offers to send again.
export function restore(saved: unknown, appointmentDate: string): AppState {
  const state = saved as Partial<AppState> | null;
  if (!state || state.schema !== 1 || !Array.isArray(state.entries)) return initialState(appointmentDate);
  const entries = state.entries.map((entry) => ({
    ...entry,
    sampleId: entry.sampleId ?? null,
    recording: entry.recording ?? null,
    recognising: null,
    readBack: entry.readBack?.status === "signing" ? null : entry.readBack,
  }));
  // The camera is never on after a reload, so a saved recorder view opens the items instead.
  const view = entries.length === 0 ? "home" : state.view === "record" ? "items" : state.view ?? "items";
  const clipCount = state.clipCount ?? Math.max(0, ...entries.map(({ recording }) => recording?.number ?? 0));
  return { schema: 1, view, appointmentDate: state.appointmentDate ?? appointmentDate, clipCount, entries };
}
