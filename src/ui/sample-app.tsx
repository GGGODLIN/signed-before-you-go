"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { Pool, ReadBackResult, RecogniseResult, SampleId } from "../domain/api";
import { MAX_RUN_CLIPS } from "../domain/caps";
import type { DraftReading, HoldReason, KeyValueChip, KeyValueKind, Model } from "../domain/drafts";
import { buildCard, type CardResult } from "../domain/items";
import { sampleById, samples } from "../samples/catalog";
import { recogniseRecording, recogniseSample, requestReadBack, type RecordedClip } from "./api-client";
import { clipBlob, clipUrl, dropAllClips, dropClip, keepClip } from "./clips";
import { Icon, type IconName } from "./icons";
import { draftLabel, readBackLabel, readingLabel } from "./labels";
import { Recorder } from "./recorder";
import {
  readBackText, reduceApp, restore, wantsAutoReadBack,
  type Action, type AppState, type ChipSource, type Entry, type Outcome, type Problem,
} from "./state";
import { loadSaved, save } from "./storage";
import styles from "./sample-app.module.css";

type Editing = { itemId: string; source: ChipSource; index: number } | null;

type PoolNotice = { pool: Pool; withPasscode: boolean } | null;

type Handlers = {
  sendAgain: (itemId: string) => void;
  recordAgain: (itemId: string) => void;
  trySample: () => void;
  skip: (itemId: string) => void;
  choose: (itemId: string, model: Model) => void;
  editChip: (itemId: string, source: ChipSource, index: number, value: string) => void;
  check: (itemId: string) => void;
  signBack: (itemId: string) => void;
  expire: (itemId: string, version: number) => void;
  setEditing: (editing: Editing) => void;
};

const pad = (value: number) => String(value).padStart(2, "0");

function tomorrow(): string {
  const date = new Date(Date.now() + 86_400_000);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function formatDay(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", {
    weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC",
  });
}

function formatMoment(iso: string): string {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

const sampleIcons: Record<SampleId, IconName> = {
  "appointment-three-oclock": "clock",
  "metformin-dose": "pill",
  "penicillin-allergy": "alert",
};

const kinds: Record<KeyValueKind, { label: string; icon: IconName }> = {
  time: { label: "Time", icon: "clock" },
  date: { label: "Date", icon: "card" },
  number: { label: "Number", icon: "pencil" },
  drug: { label: "Medicine", icon: "pill" },
};

const holdNotes: Record<HoldReason, string> = {
  "draft-disagreement": "The two IRIS 5 models read this differently. Choose one, or fix a value.",
  "model-failed": "One IRIS 5 model failed, so this item is held. Check the reading that came back.",
  "model-missing": "One IRIS 5 reading is missing, so this item is held.",
  "empty-draft": "A reading came back empty, so this item is held.",
};

export function SampleApp() {
  const [state, setState] = useState<AppState | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  // The judge passcode lives only in this component: never stored, gone after a reload.
  const [passcode, setPasscode] = useState("");
  const passcodeRef = useRef("");
  const [notice, setNotice] = useState<PoolNotice>(null);
  const [consented, setConsented] = useState(false);
  const [again, setAgain] = useState<string | null>(null);
  const current = useRef<AppState | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadSaved().then((saved) => {
      if (cancelled) return;
      const restored = restore(saved, tomorrow());
      current.current = restored;
      setState(restored);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Results reduce against the latest state, never against the render that started them.
  const dispatch = useCallback((action: Action): AppState | null => {
    const previous = current.current;
    if (!previous) return null;
    const next = reduceApp(previous, action);
    if (next === previous) return previous;
    current.current = next;
    setState(next);
    void save(next);
    return next;
  }, []);

  const notePool = useCallback((outcome: Outcome<RecogniseResult | ReadBackResult>, sent: string) => {
    if (outcome.kind === "result" && outcome.result.pool) setNotice({ pool: outcome.result.pool, withPasscode: Boolean(sent.trim()) });
  }, []);

  const signBack = useCallback(async (itemId: string) => {
    const entry = current.current?.entries.find(({ item }) => item.id === itemId);
    const text = entry ? readBackText(entry) : null;
    if (!entry || !text) return;
    const version = entry.item.currentVersion;
    dispatch({ type: "readback-started", itemId, version });
    const sent = passcodeRef.current;
    const outcome = await requestReadBack(text, version, sent);
    notePool(outcome, sent);
    dispatch({ type: "readback-settled", itemId, version, outcome });
  }, [dispatch, notePool]);

  const autoSignBack = useCallback((next: AppState | null) => {
    for (const entry of next?.entries ?? []) {
      if (wantsAutoReadBack(entry)) void signBack(entry.item.id);
    }
  }, [signBack]);

  const recognise = useCallback(async (itemId: string, version: number, clipCount: number) => {
    const entry = current.current?.entries.find(({ item }) => item.id === itemId);
    if (!entry) return;
    const sent = passcodeRef.current;
    let outcome: Outcome<RecogniseResult>;
    if (entry.sampleId) {
      outcome = await recogniseSample(entry.sampleId, version, clipCount, sent);
    } else {
      const blob = clipBlob(entry.item.clip.id);
      if (!blob || !entry.recording) return;
      const clip = { blob, mimeType: entry.recording.mimeType, durationSeconds: entry.item.clip.durationSeconds };
      outcome = await recogniseRecording(clip, version, clipCount, sent);
    }
    notePool(outcome, sent);
    autoSignBack(dispatch({ type: "recognition-settled", itemId, version, outcome }));
  }, [autoSignBack, dispatch, notePool]);

  const startSample = () => {
    const ids = samples.map(({ id }) => ({ itemId: crypto.randomUUID(), sampleId: id }));
    setEditing(null);
    dropAllClips();
    dispatch({ type: "start-sample", ids });
    for (const { itemId } of ids) void recognise(itemId, 1, ids.length);
  };

  const showRecorder = (itemId: string | null) => {
    setAgain(itemId);
    setEditing(null);
    dispatch({ type: "show", view: "record" });
  };

  // Called when the recorder stops; returns the clip number, or null when the run is already full.
  const onRecorded = (clip: RecordedClip): number | null => {
    const clipId = crypto.randomUUID();
    const saved = { id: clipId, durationSeconds: clip.durationSeconds };
    keepClip(clipId, clip.blob);
    const target = again ? current.current?.entries.find(({ item }) => item.id === again) : undefined;
    if (target?.recording) {
      const next = dispatch({ type: "re-record", itemId: target.item.id, clip: saved, mimeType: clip.mimeType });
      const updated = next?.entries.find(({ item }) => item.id === target.item.id);
      if (!next || !updated) {
        dropClip(clipId);
        return null;
      }
      dropClip(target.item.clip.id);
      void recognise(target.item.id, updated.item.currentVersion, next.entries.length);
      setAgain(null);
      dispatch({ type: "show", view: "items" });
      return target.recording.number;
    }
    const itemId = crypto.randomUUID();
    const next = dispatch({ type: "add-recording", itemId, clip: saved, mimeType: clip.mimeType });
    const entry = next?.entries.find(({ item }) => item.id === itemId);
    if (!next || !entry?.recording) {
      dropClip(clipId);
      return null;
    }
    void recognise(itemId, 1, next.entries.length);
    return entry.recording.number;
  };

  const handlers: Handlers = {
    sendAgain: (itemId) => {
      const next = dispatch({ type: "send-again", itemId });
      const entry = next?.entries.find(({ item }) => item.id === itemId);
      if (next && entry) void recognise(itemId, entry.item.currentVersion, next.entries.length);
    },
    recordAgain: (itemId) => showRecorder(itemId),
    trySample: () => startSample(),
    skip: (itemId) => {
      const entry = current.current?.entries.find(({ item }) => item.id === itemId);
      if (entry?.recording) dropClip(entry.item.clip.id);
      dispatch({ type: "skip", itemId });
    },
    choose: (itemId, model) => {
      setEditing(null);
      autoSignBack(dispatch({ type: "choose", itemId, model }));
    },
    editChip: (itemId, source, index, value) => {
      setEditing(null);
      autoSignBack(dispatch({ type: "edit-chip", itemId, source, index, value }));
    },
    check: (itemId) => dispatch({ type: "check", itemId, at: new Date().toISOString() }),
    signBack: (itemId) => void signBack(itemId),
    expire: (itemId, version) => dispatch({ type: "readback-expired", itemId, version }),
    setEditing,
  };

  if (!state) {
    return <main className={styles.shell} aria-busy="true"><p className={styles.lead}>Loading…</p></main>;
  }

  const recordings = state.entries.every(({ recording }) => recording) ? state.entries.length : 0;
  const poolNotice = <PoolNoticeLine notice={notice} />;
  if (state.view === "record") {
    const target = state.entries.find(({ item }) => item.id === again);
    return (
      <Recorder
        consented={consented}
        clipCount={recordings}
        again={target?.recording?.number ?? null}
        notice={poolNotice}
        onConsent={() => setConsented(true)}
        onRecorded={onRecorded}
        onTrySample={startSample}
        onBack={() => {
          setAgain(null);
          dispatch({ type: "show", view: state.entries.length ? "items" : "home" });
        }}
        onItems={() => {
          setAgain(null);
          dispatch({ type: "show", view: "items" });
        }}
      />
    );
  }

  const card = buildCard(state.entries.map(({ item }) => item), state.appointmentDate);
  if (state.view === "card" && card.ok) {
    return <VisitCard state={state} card={card} onBack={() => dispatch({ type: "show", view: "items" })} />;
  }
  if (state.view !== "home" && state.entries.length > 0) {
    return (
      <ItemsView
        state={state}
        card={card}
        editing={editing}
        handlers={handlers}
        notice={poolNotice}
        canRecordMore={recordings > 0 && recordings < MAX_RUN_CLIPS}
        onRecordMore={() => showRecorder(null)}
        confirmReset={confirmReset}
        onConfirmReset={setConfirmReset}
        onReset={() => {
          setConfirmReset(false);
          setEditing(null);
          dropAllClips();
          dispatch({ type: "reset" });
        }}
        onDate={(date) => dispatch({ type: "set-date", date })}
        onShow={(view) => dispatch({ type: "show", view })}
      />
    );
  }
  return (
    <Home
      hasItems={state.entries.length > 0}
      passcode={passcode}
      notice={poolNotice}
      onPasscode={(value) => {
        passcodeRef.current = value;
        setPasscode(value);
      }}
      onStart={startSample}
      onRecord={() => showRecorder(null)}
      onContinue={() => dispatch({ type: "show", view: "items" })}
    />
  );
}

function PoolNoticeLine({ notice }: { notice: PoolNotice }) {
  if (!notice || (notice.pool === "public" && !notice.withPasscode)) return null;
  const accepted = notice.pool === "judge";
  return (
    <p data-testid="pool-notice" role="status" className={accepted ? styles.poolOk : styles.poolWarn}>
      <Icon name={accepted ? "check" : "warning"} size={18} />
      {accepted
        ? "Judge passcode accepted — using the judge quota."
        : "Passcode not accepted — still using the public quota."}
    </p>
  );
}

function PrivacyNote() {
  return (
    <aside data-testid="privacy-note" className={styles.privacy}>
      <Icon name="lock" />
      <div>
        <p><strong>Your items and card stay only in this browser.</strong> This service stores nothing. Clearing browser data deletes them.</p>
        <p>Each clip goes to Sign-Speak only to be read and is deleted there right after. Sign-Speak may keep deleted files for up to 14 days and results for up to 30 days.</p>
      </div>
    </aside>
  );
}

type HomeProps = {
  hasItems: boolean;
  passcode: string;
  notice: ReactNode;
  onPasscode: (value: string) => void;
  onStart: () => void;
  onRecord: () => void;
  onContinue: () => void;
};

function Home({ hasItems, passcode, notice, onPasscode, onStart, onRecord, onContinue }: HomeProps) {
  return (
    <main className={styles.shell}>
      <header className={styles.hero}>
        <p className={styles.kicker}>ASL → English with Sign-Speak IRIS 5</p>
        <h1>Signed Before You Go</h1>
        <p className={styles.lead}>Sign what your doctor needs to know the night before. Check every number. Show a card at the appointment.</p>
      </header>
      <ol className={styles.steps}>
        <li><Icon name="film" /><span><strong>Sign</strong> one thing per clip</span></li>
        <li><Icon name="eye" /><span><strong>Check</strong> what IRIS 5 read</span></li>
        <li><Icon name="card" /><span><strong>Show</strong> your card</span></li>
      </ol>
      <section className={styles.start}>
        <button type="button" className={styles.primary} onClick={onStart}>
          <Icon name="play" /> Try the sample — no camera needed
        </button>
        <p className={styles.note}>Three short clips signed by an avatar go to live IRIS 5. Reading takes about 30 seconds.</p>
        <button type="button" className={styles.secondary} onClick={onRecord}>
          <Icon name="camera" /> Record my own clips
        </button>
        <p className={styles.note}>Camera only, no microphone. Up to 3 clips, 10 seconds each. You see what is sent before the camera turns on.</p>
        {hasItems && (
          <>
            <button type="button" className={styles.secondary} onClick={onContinue}><Icon name="back" /> Continue with my items</button>
            <p className={styles.note}>Starting the sample or a new recording replaces your items.</p>
          </>
        )}
      </section>
      <section className={styles.judge} aria-labelledby="judge-title">
        <h2 id="judge-title"><Icon name="key" /> Contest judge?</h2>
        <label className={styles.judgeField}>
          <span>Judge passcode (optional)</span>
          <input
            data-testid="judge-passcode"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={passcode}
            onChange={(event) => onPasscode(event.target.value)}
          />
        </label>
        <p className={styles.note}>Sends your requests to the quota kept for judges. Kept only in this tab until you reload; never saved.</p>
        {notice}
      </section>
      <section className={styles.sampleList} aria-labelledby="sample-list-title">
        <h2 id="sample-list-title">What the sample clips sign</h2>
        <ul>
          {samples.map((sample) => (
            <li key={sample.id}><Icon name={sampleIcons[sample.id]} /> <q>{sample.signs}</q></li>
          ))}
        </ul>
      </section>
      <PrivacyNote />
    </main>
  );
}

type ItemsViewProps = {
  state: AppState;
  card: CardResult;
  editing: Editing;
  handlers: Handlers;
  notice: ReactNode;
  canRecordMore: boolean;
  onRecordMore: () => void;
  confirmReset: boolean;
  onConfirmReset: (value: boolean) => void;
  onReset: () => void;
  onDate: (date: string) => void;
  onShow: (view: AppState["view"]) => void;
};

function ItemsView(props: ItemsViewProps) {
  const { state, card, editing, handlers, notice, canRecordMore, onRecordMore, confirmReset, onConfirmReset, onReset, onDate, onShow } = props;
  const onCard = card.ok ? card.card.items.length : 0;
  return (
    <main className={styles.shell}>
      <nav className={styles.bar} aria-label="Sample">
        <button type="button" className={styles.ghost} onClick={() => onShow("home")}><Icon name="back" /> Home</button>
        <button type="button" className={styles.ghost} onClick={() => onConfirmReset(true)}><Icon name="trash" /> Start over</button>
      </nav>
      {confirmReset && (
        <div role="alertdialog" aria-labelledby="reset-question" className={styles.confirm}>
          <p id="reset-question">Delete all items and the card from this browser?</p>
          <div className={styles.row}>
            <button type="button" className={styles.danger} onClick={onReset}><Icon name="trash" /> Yes, delete everything</button>
            <button type="button" className={styles.secondary} onClick={() => onConfirmReset(false)}>Keep them</button>
          </div>
        </div>
      )}
      {notice}
      <header className={styles.hero}>
        <h1>Check each item</h1>
        <p className={styles.lead}>Fix any wrong value, then tap <strong>Looks right</strong>. Only checked items go on your card.</p>
      </header>
      <label className={styles.date}>
        <span><Icon name="clock" /> Appointment date</span>
        <input type="date" value={state.appointmentDate} onChange={(event) => onDate(event.target.value)} />
      </label>
      <ol className={styles.entries}>
        {state.entries.map((entry) => (
          <li key={entry.item.id}>
            <EntryCard entry={entry} editing={editing?.itemId === entry.item.id ? editing : null} handlers={handlers} />
          </li>
        ))}
      </ol>
      {canRecordMore && (
        <button type="button" className={styles.secondary} onClick={onRecordMore}>
          <Icon name="camera" /> Record another clip
        </button>
      )}
      <PrivacyNote />
      <footer data-testid="card-dock" className={styles.dock}>
        <p><strong>{onCard}</strong> of {state.entries.length} on card</p>
        <button type="button" className={styles.primary} disabled={!card.ok} onClick={() => onShow("card")}>
          <Icon name="card" /> Show my card
        </button>
      </footer>
    </main>
  );
}

function EntryCard({ entry, editing, handlers }: { entry: Entry; editing: Editing; handlers: Handlers }) {
  const sample = entry.sampleId ? sampleById(entry.sampleId) : null;
  const recorded = entry.recording;
  const { item } = entry;
  const id = item.id;
  const onCard = item.check?.version === item.currentVersion && Boolean(item.draft?.text.trim());
  const reading = entry.recognising === item.currentVersion;
  const comparison = item.comparison;
  const held = !item.draft && comparison?.held ? comparison : null;
  const problem = entry.problem?.version === item.currentVersion ? entry.problem.value : null;
  const unread = !reading && !comparison && !item.draft;
  const editAt = (source: ChipSource) => editing?.source === source ? editing.index : null;
  const ownClip = recorded ? clipUrl(item.clip.id) : null;
  const testId = recorded ? `item-recording-${recorded.number}` : `item-${entry.sampleId}`;

  return (
    <article data-testid={testId} className={styles.entry}>
      <header className={styles.entryHead}>
        <span className={styles.entryIcon}><Icon name={entry.sampleId ? sampleIcons[entry.sampleId] : "film"} /></span>
        <h2>{sample?.title ?? `Clip ${recorded?.number ?? ""}`}</h2>
        <span data-testid="version" className={styles.version}>Version {item.currentVersion}</span>
        <span data-testid="card-badge" className={onCard ? styles.onCard : styles.offCard}>
          {onCard && item.check ? `On card · checked ${formatTime(item.check.at)}` : "Not on card"}
        </span>
      </header>

      {sample && (
        <div className={styles.clip}>
          <video src={sample.clip} muted playsInline controls preload="metadata" aria-label={`Sample clip: ${sample.title}`} />
          <p><Icon name="film" size={18} /> Pre-recorded avatar clip. It signs: <q>{sample.signs}</q></p>
        </div>
      )}
      {recorded && (
        <div className={styles.clip}>
          {ownClip
            ? <video src={ownClip} muted playsInline controls preload="metadata" aria-label={`Your clip ${recorded.number}`} />
            : <span className={styles.noClip}><Icon name="film" /></span>}
          <p>
            <Icon name="camera" size={18} /> Your recording, {item.clip.durationSeconds.toFixed(1)} s.{" "}
            {ownClip ? "It stays in this tab only." : "The video is not kept after a reload; record again to replace it."}
          </p>
        </div>
      )}

      {reading && (
        <p data-testid="status" role="status" className={styles.status}>
          <span className={styles.spinner} aria-hidden="true" /> Reading the signing with live IRIS 5… about 30 seconds
        </p>
      )}
      {unread && <p data-testid="status" className={styles.status}><Icon name="repeat" /> Not read yet. Send it again.</p>}
      {problem && (
        <ProblemLine testId="failure" problem={problem}>
          {sample && (problem.action === "try-sample"
            ? <p>Showing a <strong>replayed sample</strong>: a saved real IRIS 5 run of this clip.</p>
            : <p>Showing a <strong>replayed sample</strong> for now.</p>)}
          {recorded && problem.action === "try-sample" && (
            <button type="button" className={styles.secondary} onClick={handlers.trySample}>
              <Icon name="play" /> Try the sample — no camera needed
            </button>
          )}
        </ProblemLine>
      )}

      {held && (
        <section className={styles.held}>
          <p data-testid="held-note" className={styles.heldNote}><Icon name="warning" /> {holdNotes[held.reason]}</p>
          <div className={styles.readings}>
            {(["glance", "gaze"] as const).map((model, index) => {
              const value = held.readings[model];
              if (!value) return null;
              return (
                <ReadingBlock
                  key={model}
                  testId={`reading-${model}`}
                  title={`Reading ${index === 0 ? "A" : "B"}`}
                  reading={value}
                  label={readingLabel(entry, model)}
                  editing={editAt(model)}
                  onEdit={(chip) => handlers.setEditing({ itemId: id, source: model, index: chip })}
                  onSave={(chip, text) => handlers.editChip(id, model, chip, text)}
                  onCancel={() => handlers.setEditing(null)}
                >
                  <button type="button" className={styles.secondary} onClick={() => handlers.choose(id, model)}>
                    <Icon name="check" /> Use this reading
                  </button>
                </ReadingBlock>
              );
            })}
          </div>
        </section>
      )}

      {item.draft && (
        <ReadingBlock
          testId="draft"
          title="English draft"
          reading={item.draft}
          label={draftLabel(entry)}
          editing={editAt("draft")}
          onEdit={(chip) => handlers.setEditing({ itemId: id, source: "draft", index: chip })}
          onSave={(chip, text) => handlers.editChip(id, "draft", chip, text)}
          onCancel={() => handlers.setEditing(null)}
        />
      )}

      {(item.draft || held) && <ReadBackPanel entry={entry} handlers={handlers} />}

      <div className={styles.actions}>
        {(reading || unread || problem?.action === "record-again") && (sample || ownClip) && (
          <button type="button" className={styles.secondary} onClick={() => handlers.sendAgain(id)}>
            <Icon name="repeat" /> Send again
          </button>
        )}
        {recorded && (reading || unread || problem) && (
          <button type="button" className={styles.secondary} onClick={() => handlers.recordAgain(id)}>
            <Icon name="camera" /> Record again
          </button>
        )}
        {problem?.action === "skip" && (
          <button type="button" className={styles.secondary} onClick={() => handlers.skip(id)}>
            <Icon name="skip" /> Skip this item
          </button>
        )}
        {item.draft && !onCard && (
          <button type="button" className={styles.check} onClick={() => handlers.check(id)}>
            <Icon name="check" /> Looks right — put on card
          </button>
        )}
        {held && <p className={styles.hint}><Icon name="warning" size={18} /> Choose a reading or fix a value first.</p>}
      </div>
    </article>
  );
}

function ProblemLine({ testId, problem, children }: { testId: string; problem: Problem; children?: ReactNode }) {
  return (
    <div data-testid={testId} role="alert" className={styles.problem}>
      <Icon name="alert" />
      <div>
        <p><strong>{problem.what} unavailable:</strong> {problem.reason}.</p>
        {problem.detail && <p className={styles.detail}>{problem.detail}</p>}
        {children}
      </div>
    </div>
  );
}

function highlight({ text, chips }: DraftReading): ReactNode[] {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const chip of chips) {
    if (chip.start > end) parts.push(text.slice(end, chip.start));
    parts.push(<mark key={`${chip.kind}-${chip.start}`}>{text.slice(chip.start, chip.end)}</mark>);
    end = chip.end;
  }
  if (end < text.length) parts.push(text.slice(end));
  return parts;
}

type ReadingBlockProps = {
  testId: string;
  title: string;
  reading: DraftReading;
  label: string;
  editing: number | null;
  onEdit: (index: number) => void;
  onSave: (index: number, value: string) => void;
  onCancel: () => void;
  children?: ReactNode;
};

function ReadingBlock({ testId, title, reading, label, editing, onEdit, onSave, onCancel, children }: ReadingBlockProps) {
  return (
    <div data-testid={testId} className={styles.reading}>
      <h3>{title}</h3>
      <p data-testid="reading-text" className={styles.readingText}>{highlight(reading)}</p>
      {reading.chips.length > 0 && (
        <ul className={styles.chips} aria-label="Key values">
          {reading.chips.map((chip, index) => (
            <li key={`${chip.kind}-${chip.start}`}>
              {editing === index
                ? <ChipEditor chip={chip} onSave={(value) => onSave(index, value)} onCancel={onCancel} />
                : (
                  <button type="button" className={styles.chip} aria-label={`Edit ${chip.value}`} onClick={() => onEdit(index)}>
                    <Icon name={kinds[chip.kind].icon} size={18} />
                    <span className={styles.chipKind}>{kinds[chip.kind].label}</span>
                    <span data-testid="chip-value" className={styles.chipValue}>{chip.value}</span>
                    <Icon name="pencil" size={16} />
                  </button>
                )}
            </li>
          ))}
        </ul>
      )}
      <p data-testid="source" className={styles.source}>{label}</p>
      {children}
    </div>
  );
}

function ChipEditor({ chip, onSave, onCancel }: { chip: KeyValueChip; onSave: (value: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState(chip.value);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  return (
    <form
      className={styles.chipForm}
      onSubmit={(event) => {
        event.preventDefault();
        if (value.trim()) onSave(value);
      }}
    >
      <label>
        <span>New value</span>
        <input ref={input} value={value} onChange={(event) => setValue(event.target.value)} />
      </label>
      <button type="submit" className={styles.check} disabled={!value.trim()}>Save</button>
      <button type="button" className={styles.ghost} onClick={onCancel}>Cancel</button>
    </form>
  );
}

function ReadBackPanel({ entry, handlers }: { entry: Entry; handlers: Handlers }) {
  const { item } = entry;
  const readBack = entry.readBack?.version === item.currentVersion ? entry.readBack : null;
  const both = !item.draft;
  return (
    <section data-testid="readback" className={styles.readback}>
      <h3><Icon name="avatar" /> Avatar signs it back</h3>
      {readBack?.status === "signing" && (
        <p role="status" className={styles.status}>
          <span className={styles.spinner} aria-hidden="true" /> The avatar is signing {both ? "both readings" : "this version"}… about 10 seconds
        </p>
      )}
      {readBack?.status === "ready" && item.readBack && (
        <>
          <video
            src={item.readBack}
            autoPlay
            muted
            loop
            playsInline
            controls
            aria-label="Avatar signing the English back in ASL"
            onError={() => handlers.expire(item.id, item.currentVersion)}
          />
          {both && <p className={styles.note}>It signs reading A, then reading B.</p>}
          <p data-testid="source" className={styles.source}>{readBackLabel(entry, readBack)}</p>
        </>
      )}
      {readBack?.status === "failed" && (
        <ProblemLine testId="readback-failure" problem={readBack.problem}>
          <button type="button" className={styles.secondary} onClick={() => handlers.signBack(item.id)}>
            <Icon name="repeat" /> Try again
          </button>
        </ProblemLine>
      )}
      {!readBack && (
        <button type="button" className={styles.secondary} onClick={() => handlers.signBack(item.id)}>
          <Icon name="avatar" /> Sign it back to me
        </button>
      )}
    </section>
  );
}

function VisitCard({ state, card, onBack }: { state: AppState; card: Extract<CardResult, { ok: true }>; onBack: () => void }) {
  const checkedAt = card.card.items.reduce((latest, { checkedAt: at }) =>
    Date.parse(at) > Date.parse(latest) ? at : latest, card.card.items[0].checkedAt);
  const date = state.appointmentDate;
  return (
    <main className={styles.cardShell}>
      <section data-testid="visit-card" className={styles.visitCard} aria-labelledby="card-title">
        <h1 id="card-title">I need an ASL interpreter</h1>
        <p data-testid="card-date" className={styles.cardMeta}>
          <Icon name="clock" /> Appointment: {date ? <time dateTime={date}>{formatDay(date)}</time> : "date not set"}
        </p>
        <p data-testid="card-checked" className={styles.cardMeta}>
          <Icon name="check" /> Checked by me: <time dateTime={checkedAt}>{formatMoment(checkedAt)}</time>
        </p>
        <ol className={styles.cardItems}>
          {card.card.items.map((cardItem) => {
            const entry = state.entries.find(({ item }) => item.id === cardItem.id);
            return (
              <li key={cardItem.id} data-testid="card-item">
                <p data-testid="card-item-text" className={styles.cardText}>{cardItem.text}</p>
                <p data-testid="source" className={styles.cardSource}>{entry ? draftLabel(entry) : "source unknown"}</p>
              </li>
            );
          })}
        </ol>
        <p data-testid="card-disclaimer" className={styles.disclaimer}>
          <Icon name="warning" /> AI-drafted, checked by me — not a substitute for an interpreter.
        </p>
      </section>
      <button type="button" className={styles.secondary} onClick={onBack}><Icon name="back" /> Back to my items</button>
    </main>
  );
}
