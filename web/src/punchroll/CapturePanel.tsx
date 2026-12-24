// A microphone take for punch and roll: record, stop, discard and retry, with the input level and
// the elapsed time. The microphone is asked for only from a button here, and released when the take
// ends, when the page is left and when the panel goes away.
import { useEffect, useState } from "react";
import { Alert, Button } from "@readysetcloud/ui";
import { meterPosition } from "../recorder/wav";
import { formatTime } from "../transcript/timeline";
import { browserCaptureDeps } from "./browserCapture";
import { MicCapture, type CaptureSnapshot, type CaptureState } from "./micCapture";

const STATUS: Record<CaptureState, string> = {
  idle: "Not recording",
  requesting: "Waiting for the microphone…",
  recording: "● Recording",
  stopping: "Finishing the take…",
  stopped: "Take recorded",
  error: "Not recording",
};

export interface CaptureViewProps {
  snapshot: CaptureSnapshot;
  onStart(): void;
  onStop(): void;
  onDiscard(): void;
  onRetry(): void;
}

export function CaptureView({ snapshot, onStart, onStop, onDiscard, onRetry }: CaptureViewProps) {
  const { state, problem, take, elapsedSeconds, level } = snapshot;
  const recording = state === "recording";
  return (
    <section className="space-y-4" aria-label="Microphone take">
      {problem && <Alert variant="error">{problem.message}</Alert>}
      <p className={recording ? "font-semibold text-error-600" : "font-semibold"} role="status">{state === "error" && take ? "Take cut short" : STATUS[state]}</p>
      <p className="font-mono text-3xl tabular-nums" role="timer" aria-label="Elapsed time">{formatTime(elapsedSeconds)}</p>
      <label className="flex items-center gap-2">
        <span>Input level</span>
        <meter className="w-64" min={0} max={1} value={meterPosition(level)} />
      </label>
      <div className="flex flex-wrap gap-2">
        {state === "idle" && <Button onClick={onStart}>Record</Button>}
        {state === "requesting" && <Button variant="secondary" onClick={onDiscard}>Cancel</Button>}
        {recording && <Button onClick={onStop}>Stop</Button>}
        {(recording || state === "stopped" || state === "error") && <Button variant="secondary" onClick={onDiscard}>Discard</Button>}
        {(state === "stopped" || state === "error") && <Button variant="secondary" onClick={onRetry}>Retry</Button>}
      </div>
    </section>
  );
}

export function CapturePanel() {
  const [capture, setCapture] = useState<MicCapture>();
  const [snapshot, setSnapshot] = useState<CaptureSnapshot>({ state: "idle", elapsedSeconds: 0, level: 0 });

  // Made in an effect so that each mount has its own, disposed with it.
  useEffect(() => {
    const next = new MicCapture(browserCaptureDeps());
    next.subscribe(setSnapshot);
    setCapture(next);
    setSnapshot(next.snapshot());
    // Leaving the page lets the microphone go; a page restored from the back/forward cache keeps the take.
    const leave = () => void next.stop();
    window.addEventListener("pagehide", leave);
    return () => { window.removeEventListener("pagehide", leave); next.dispose(); };
  }, []);

  // The clock moves between the recorder's own updates.
  useEffect(() => {
    if (!capture || snapshot.state !== "recording") return;
    const timer = setInterval(() => setSnapshot(capture.snapshot()), 250);
    return () => clearInterval(timer);
  }, [capture, snapshot.state]);

  return (
    <CaptureView snapshot={snapshot}
      onStart={() => void capture?.start()} onStop={() => void capture?.stop()}
      onDiscard={() => void capture?.discard()} onRetry={() => void capture?.retry()} />
  );
}
