"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { MAX_CLIP_SECONDS, MAX_RUN_CLIPS } from "../domain/caps";
import type { RecordedClip } from "./api-client";
import { Icon } from "./icons";
import styles from "./sample-app.module.css";

const MAX_CLIP_MS = MAX_CLIP_SECONDS * 1000;
// Leave room for timer jitter and the final stop event without relaxing the server's duration cap.
const STOP_AFTER_MS = MAX_CLIP_MS - 100;
const STOP_EVENT_GRACE_MS = 250;
// 640×480 at about 1 Mbps keeps a 10-second clip near 1.25 MB, far under the host's 4.5 MB body limit.
const VIDEO = { width: { ideal: 640 }, height: { ideal: 480 } };
const BITS_PER_SECOND = 1_000_000;

type Camera =
  | { status: "starting" }
  | { status: "live" }
  | { status: "blocked"; reason: "denied" | "missing" | "failed" };

// Safari records mp4 and Firefox only webm; Sign-Speak accepted both in the 2026-12-20 probe.
function pickMimeType(): string {
  if (typeof MediaRecorder === "undefined") return "";
  if (MediaRecorder.isTypeSupported("video/mp4")) return "video/mp4";
  return MediaRecorder.isTypeSupported("video/webm") ? "video/webm" : "";
}

function blockedReason(error: unknown): "denied" | "missing" | "failed" {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "missing";
  return "failed";
}

type RecorderProps = {
  consented: boolean;
  clipCount: number;
  again: number | null;
  notice: ReactNode;
  onConsent: () => void;
  onStarted: () => void;
  onRecorded: (clip: RecordedClip) => number | null;
  onTrySample: () => void;
  onBack: () => void;
  onItems: () => void;
};

export function Recorder({ consented, clipCount, again, notice, onConsent, onStarted, onRecorded, onTrySample, onBack, onItems }: RecorderProps) {
  return (
    <main className={styles.shell}>
      <nav className={styles.bar} aria-label="Recording">
        <button type="button" className={styles.ghost} onClick={onBack}><Icon name="back" /> Back</button>
      </nav>
      {notice}
      {consented
        ? <CameraPanel clipCount={clipCount} again={again} onStarted={onStarted} onRecorded={onRecorded} onTrySample={onTrySample} onItems={onItems} />
        : <Consent onConsent={onConsent} onBack={onBack} />}
    </main>
  );
}

function Consent({ onConsent, onBack }: { onConsent: () => void; onBack: () => void }) {
  return (
    <section data-testid="consent" className={styles.consent} aria-labelledby="consent-title">
      <h1 id="consent-title">Before the camera turns on</h1>
      <ul className={styles.facts}>
        <li><Icon name="film" /><span>Each clip you record is sent to <strong>Sign-Speak</strong>, where two IRIS 5 models read it.</span></li>
        <li><Icon name="lock" /><span>This service stores nothing. Your items and card stay only in this browser.</span></li>
        <li><Icon name="trash" /><span>We ask Sign-Speak to delete the clip after reading. Sign-Speak may keep deleted bytes for up to 14 days and results for up to 30 days.</span></li>
        <li><Icon name="avatar" /><span>The English text, including your edits, goes to Sign-Speak to make the signing-avatar video.</span></li>
        <li><Icon name="camera" /><span>Camera only — no microphone. Each clip stops at 10 seconds, up to 3 clips.</span></li>
      </ul>
      <div className={styles.row}>
        <button type="button" className={styles.primary} onClick={onConsent}><Icon name="check" /> I agree — turn on the camera</button>
        <button type="button" className={styles.secondary} onClick={onBack}>Not now</button>
      </div>
    </section>
  );
}

type CameraPanelProps = Pick<RecorderProps, "clipCount" | "again" | "onStarted" | "onRecorded" | "onTrySample" | "onItems">;

function CameraPanel({ clipCount, again, onStarted, onRecorded, onTrySample, onItems }: CameraPanelProps) {
  const [camera, setCamera] = useState<Camera>({ status: "starting" });
  const [attempt, setAttempt] = useState(0);
  const [recording, setRecording] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(MAX_CLIP_SECONDS);
  const [saved, setSaved] = useState<string | null>(null);
  const preview = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const stopCurrent = useRef<(() => void) | null>(null);
  const timers = useRef<{ tick: number; stop: number } | null>(null);
  const report = useRef(onRecorded);
  useLayoutEffect(() => {
    report.current = onRecorded;
  });

  const clearTimers = useCallback(() => {
    if (!timers.current) return;
    window.clearInterval(timers.current.tick);
    window.clearTimeout(timers.current.stop);
    timers.current = null;
  }, []);

  const disposeRecording = useCallback(() => {
    clearTimers();
    const active = recorder.current;
    recorder.current = null;
    stopCurrent.current = null;
    if (!active) return;
    // Even an inactive recorder can still have a queued stop event.
    active.ondataavailable = null;
    active.onstop = null;
    active.onerror = null;
    if (active.state !== "inactive") {
      try { active.stop(); } catch { /* the camera may have already stopped */ }
    }
  }, [clearTimers]);

  const releaseCamera = useCallback(() => {
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
  }, []);

  const failRecording = useCallback(() => {
    disposeRecording();
    releaseCamera();
    setRecording(false);
    setSaved(null);
    setCamera({ status: "blocked", reason: "failed" });
  }, [disposeRecording, releaseCamera]);

  useLayoutEffect(() => disposeRecording, [disposeRecording]);
  useEffect(() => {
    let cancelled = false;
    let track: MediaStreamTrack | undefined;
    const devices = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
    if (!devices?.getUserMedia || typeof MediaRecorder !== "function") {
      queueMicrotask(() => { if (!cancelled) failRecording(); });
    } else {
      void Promise.resolve().then(() => devices.getUserMedia({ video: VIDEO, audio: false })).then((media) => {
        if (cancelled) {
          media.getTracks().forEach((track) => track.stop());
          return;
        }
        stream.current = media;
        [track] = media.getVideoTracks();
        if (track?.readyState !== "live") {
          failRecording();
          return;
        }
        track.addEventListener("ended", failRecording, { once: true });
        if (preview.current) preview.current.srcObject = media;
        setCamera({ status: "live" });
      }, (error: unknown) => {
        if (!cancelled) setCamera({ status: "blocked", reason: blockedReason(error) });
      });
    }
    return () => {
      cancelled = true;
      track?.removeEventListener("ended", failRecording);
      disposeRecording();
      releaseCamera();
    };
  }, [attempt, disposeRecording, failRecording, releaseCamera]);

  const limitReached = again === null && clipCount >= MAX_RUN_CLIPS;

  const start = () => {
    const media = stream.current;
    if (!media || recorder.current || limitReached) return;
    let active: MediaRecorder;
    let mimeType: string;
    try {
      if (!media.getVideoTracks().some((track) => track.readyState === "live")) return failRecording();
      mimeType = pickMimeType();
      active = new MediaRecorder(media, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: BITS_PER_SECOND });
    } catch {
      return failRecording();
    }
    const chunks: Blob[] = [];
    let stoppedAt: number | null = null;
    const stop = () => {
      if (recorder.current !== active || active.state === "inactive") return;
      stoppedAt = performance.now();
      try { active.stop(); } catch { failRecording(); }
    };
    active.ondataavailable = (event) => {
      if (recorder.current === active && event.data.size > 0) chunks.push(event.data);
    };
    active.onerror = () => { if (recorder.current === active) failRecording(); };
    active.onstop = () => {
      if (recorder.current !== active) return;
      disposeRecording();
      setRecording(false);
      const now = performance.now();
      const elapsed = (stoppedAt ?? now) - startedAt;
      if (elapsed > MAX_CLIP_MS || now - startedAt > MAX_CLIP_MS + STOP_EVENT_GRACE_MS) {
        setSaved("That clip ran past 10 seconds — record it again");
        return;
      }
      const type = active.mimeType || mimeType || "video/webm";
      const durationSeconds = elapsed / 1000;
      const blob = new Blob(chunks, { type });
      if (blob.size === 0) return failRecording();
      const number = report.current({ blob, mimeType: type, durationSeconds });
      setSaved(number === null
        ? "This clip was not kept: the run already has 3 clips."
        : `Clip ${number} saved (${durationSeconds.toFixed(1)} s). It is being read with live IRIS 5.`);
    };
    recorder.current = active;
    stopCurrent.current = stop;
    const startedAt = performance.now();
    try { active.start(); } catch { return failRecording(); }
    timers.current = {
      tick: window.setInterval(() => {
        setSecondsLeft(Math.max(0, Math.ceil((MAX_CLIP_MS - (performance.now() - startedAt)) / 1000)));
      }, 200),
      stop: window.setTimeout(stop, STOP_AFTER_MS),
    };
    setSecondsLeft(MAX_CLIP_SECONDS);
    setSaved(null);
    setRecording(true);
    onStarted();
  };

  if (camera.status === "blocked") {
    const titles = { denied: "The camera is blocked", missing: "No camera was found", failed: "The camera did not start" };
    return (
      <section data-testid="camera-blocked" className={styles.consent} aria-labelledby="blocked-title">
        <h1 id="blocked-title"><Icon name="alert" /> {titles[camera.reason]}</h1>
        <p className={styles.lead}>
          {camera.reason === "denied"
            ? "Allow the camera for this site in your browser settings and try again, or use the sample clips instead."
            : "Check that a camera is connected and free, or use the sample clips instead."}
        </p>
        <div className={styles.row}>
          <button type="button" className={styles.primary} onClick={onTrySample}><Icon name="play" /> Try the sample — no camera needed</button>
          <button
            type="button"
            className={styles.secondary}
            onClick={() => {
              setCamera({ status: "starting" });
              setAttempt((value) => value + 1);
            }}
          >
            <Icon name="repeat" /> Try the camera again
          </button>
        </div>
      </section>
    );
  }

  const status = recording
    ? `Recording… ${secondsLeft} s left`
    : saved ?? (camera.status === "live" ? "Camera on. Up to 3 clips, 10 seconds each." : "Turning the camera on…");
  const label = again !== null ? `Record clip ${again} again` : limitReached ? "Record clip" : `Record clip ${clipCount + 1} of ${MAX_RUN_CLIPS}`;

  return (
    <section className={styles.recorder} aria-labelledby="recorder-title">
      <h1 id="recorder-title">{again !== null ? `Record clip ${again} again` : "Record one thing per clip"}</h1>
      <p className={styles.lead}>Sign one thing your doctor should know. Recording stops by itself at 10 seconds.</p>
      <div className={styles.cameraFrame}>
        <video data-testid="camera-preview" ref={preview} autoPlay muted playsInline aria-label="Camera preview" />
        {recording && <span className={styles.recBadge}><Icon name="record" size={14} /> REC {secondsLeft} s</span>}
      </div>
      <p data-testid="recorder-status" role="status" className={styles.status}>{status}</p>
      <div className={styles.row}>
        {recording
          ? <button type="button" className={styles.danger} onClick={() => stopCurrent.current?.()}><Icon name="stop" /> Stop</button>
          : (
            <button type="button" className={styles.primary} disabled={camera.status !== "live" || limitReached} onClick={start}>
              <Icon name="record" /> {label}
            </button>
          )}
        <button type="button" className={styles.secondary} disabled={recording} onClick={onItems}>
          <Icon name="eye" /> Check my items
        </button>
      </div>
      {limitReached && (
        <p data-testid="clip-limit" className={styles.hint}>
          <Icon name="warning" size={18} /> 3 of 3 clips recorded — that is the most for one run. Check your items, or start over to record new ones.
        </p>
      )}
      <p className={styles.note}>Clips in this run: {Math.min(clipCount, MAX_RUN_CLIPS)} of {MAX_RUN_CLIPS}</p>
    </section>
  );
}
