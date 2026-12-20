"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { MAX_CLIP_SECONDS, MAX_RUN_CLIPS } from "../domain/caps";
import type { RecordedClip } from "./api-client";
import { Icon } from "./icons";
import styles from "./sample-app.module.css";

// Stops just before the server's 10-second cap so the measured length never goes over it.
const STOP_AFTER_MS = MAX_CLIP_SECONDS * 1000 - 100;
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
  onRecorded: (clip: RecordedClip) => number | null;
  onTrySample: () => void;
  onBack: () => void;
  onItems: () => void;
};

export function Recorder({ consented, clipCount, again, notice, onConsent, onRecorded, onTrySample, onBack, onItems }: RecorderProps) {
  return (
    <main className={styles.shell}>
      <nav className={styles.bar} aria-label="Recording">
        <button type="button" className={styles.ghost} onClick={onBack}><Icon name="back" /> Back</button>
      </nav>
      {notice}
      {consented
        ? <CameraPanel clipCount={clipCount} again={again} onRecorded={onRecorded} onTrySample={onTrySample} onItems={onItems} />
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
        <li><Icon name="trash" /><span>The clip is deleted at Sign-Speak right after reading. Sign-Speak may keep the deleted bytes for up to 14 days and the reading results for up to 30 days.</span></li>
        <li><Icon name="camera" /><span>Camera only — no microphone. Each clip stops at 10 seconds, up to 3 clips.</span></li>
      </ul>
      <div className={styles.row}>
        <button type="button" className={styles.primary} onClick={onConsent}><Icon name="check" /> I agree — turn on the camera</button>
        <button type="button" className={styles.secondary} onClick={onBack}>Not now</button>
      </div>
    </section>
  );
}

type CameraPanelProps = Pick<RecorderProps, "clipCount" | "again" | "onRecorded" | "onTrySample" | "onItems">;

function CameraPanel({ clipCount, again, onRecorded, onTrySample, onItems }: CameraPanelProps) {
  const [camera, setCamera] = useState<Camera>({ status: "starting" });
  const [attempt, setAttempt] = useState(0);
  const [recording, setRecording] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(MAX_CLIP_SECONDS);
  const [saved, setSaved] = useState<string | null>(null);
  const preview = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const timers = useRef<number[]>([]);
  const report = useRef(onRecorded);
  useEffect(() => {
    report.current = onRecorded;
  });

  useEffect(() => {
    let cancelled = false;
    const devices = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
    if (!devices?.getUserMedia) {
      queueMicrotask(() => setCamera({ status: "blocked", reason: "failed" }));
      return;
    }
    devices.getUserMedia({ video: VIDEO, audio: false }).then((media) => {
      if (cancelled) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      stream.current = media;
      if (preview.current) preview.current.srcObject = media;
      setCamera({ status: "live" });
    }, (error: unknown) => {
      if (!cancelled) setCamera({ status: "blocked", reason: blockedReason(error) });
    });
    return () => {
      cancelled = true;
      timers.current.forEach((timer) => window.clearTimeout(timer));
      const active = recorder.current;
      // Leaving mid-recording discards the clip instead of sending it.
      if (active && active.state !== "inactive") {
        active.ondataavailable = null;
        active.onstop = null;
        active.stop();
      }
      stream.current?.getTracks().forEach((track) => track.stop());
      stream.current = null;
    };
  }, [attempt]);

  const limitReached = again === null && clipCount >= MAX_RUN_CLIPS;

  const start = () => {
    const media = stream.current;
    if (!media || recording || limitReached) return;
    const mimeType = pickMimeType();
    const active = new MediaRecorder(media, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: BITS_PER_SECOND });
    const chunks: Blob[] = [];
    let startedAt = performance.now();
    active.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    active.onstart = () => {
      startedAt = performance.now();
      const tick = window.setInterval(() => {
        setSecondsLeft(Math.max(0, Math.ceil((STOP_AFTER_MS - (performance.now() - startedAt)) / 1000)));
      }, 200);
      const stop = window.setTimeout(() => {
        if (active.state !== "inactive") active.stop();
      }, STOP_AFTER_MS);
      timers.current = [tick, stop];
    };
    active.onstop = () => {
      timers.current.forEach((timer) => window.clearTimeout(timer));
      timers.current = [];
      const seconds = Math.min((performance.now() - startedAt) / 1000, MAX_CLIP_SECONDS);
      const type = active.mimeType || mimeType || "video/webm";
      const durationSeconds = Math.round(seconds * 100) / 100;
      setRecording(false);
      const number = report.current({ blob: new Blob(chunks, { type }), mimeType: type, durationSeconds });
      setSaved(number === null
        ? "This clip was not kept: the run already has 3 clips."
        : `Clip ${number} saved (${durationSeconds.toFixed(1)} s). It is being read with live IRIS 5.`);
    };
    recorder.current = active;
    setSecondsLeft(MAX_CLIP_SECONDS);
    setSaved(null);
    setRecording(true);
    active.start();
  };

  const stop = () => {
    if (recorder.current && recorder.current.state !== "inactive") recorder.current.stop();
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
          ? <button type="button" className={styles.danger} onClick={stop}><Icon name="stop" /> Stop</button>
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
