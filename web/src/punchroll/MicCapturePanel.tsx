// The controls for one microphone take: record, level, recording indicator, elapsed time, stop,
// discard and retry. Nothing asks for the microphone until a button is pressed, and leaving the
// panel releases it.
import { useEffect, useState } from "react";
import { Alert, Button } from "@readysetcloud/ui";
import { CheckIcon, CloseIcon, MicIcon } from "../components/icons";
import { meterPosition } from "../recorder/wav";
import { formatTime } from "../transcript/timeline";
import { browserMicDeps } from "./browserMic";
import { MicCapture, type CaptureSnapshot, type CaptureState } from "./micCapture";

const IDLE: CaptureSnapshot = { state: "idle", elapsedSeconds: 0, level: 0 };

const STATUS: Record<CaptureState, string> = {
  idle: "Not recording", requesting: "Waiting for the microphone", recording: "Rec", stopping: "Saving", stopped: "Take", error: "Problem",
};

export function MicCapturePanel() {
  const [capture, setCapture] = useState<MicCapture>();
  const [snapshot, setSnapshot] = useState(IDLE);
  useEffect(() => {
    const next = new MicCapture(browserMicDeps());
    next.subscribe(setSnapshot);
    setCapture(next);
    setSnapshot(next.snapshot());
    return () => next.dispose();
  }, []);

  return (
    <MicCaptureView snapshot={snapshot}
      onRecord={() => void capture?.start()} onStop={() => void capture?.stop()}
      onDiscard={() => void capture?.discard()} onRetry={() => void capture?.retry()} />
  );
}

export function MicCaptureView({ snapshot, onRecord, onStop, onDiscard, onRetry }: {
  snapshot: CaptureSnapshot;
  onRecord(): void;
  onStop(): void;
  onDiscard(): void;
  onRetry(): void;
}) {
  const { state, problem, take, elapsedSeconds, level } = snapshot;
  const position = meterPosition(level);
  return (
    <section className="grid gap-3" aria-label="Microphone take">
      {problem && <Alert variant="error">{problem.message}</Alert>}
      <div className="flex flex-wrap items-center gap-3">
        <span className={`console-state${state === "recording" ? " console-state-recording" : ""}`} role="status">
          {state === "recording" && <span aria-hidden>● </span>}{STATUS[state]}
        </span>
        <span className="console-time" role="timer" aria-label="Recorded time">{formatTime(elapsedSeconds)}</span>
        <div className="led" role="meter" aria-label="Input level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(position * 100)}>
          <div className="led-fill" style={{ clipPath: `inset(0 ${((1 - position) * 100).toFixed(1)}% 0 0)` }} />
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {state === "idle" && <Button onClick={onRecord}><MicIcon /> Record</Button>}
        {(state === "requesting" || state === "recording") && (
          <Button onClick={onStop}><CheckIcon /> {state === "requesting" ? "Cancel" : "Stop"}</Button>
        )}
        {(state === "recording" || state === "stopped" || (state === "error" && take)) && (
          <Button variant="secondary" onClick={onDiscard}><CloseIcon /> Discard</Button>
        )}
        {(state === "stopped" || state === "error") && <Button variant="secondary" onClick={onRetry}><MicIcon /> Retry</Button>}
      </div>
    </section>
  );
}
