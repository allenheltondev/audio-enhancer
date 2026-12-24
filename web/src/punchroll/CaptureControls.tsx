// The controls for one punch-and-roll take: record, level, indicator, elapsed time, stop, discard
// and retry. The microphone is asked for only when a button here is pressed, and released when the
// controls go away.
import { useEffect, useRef, useState } from "react";
import { Alert, Button } from "@readysetcloud/ui";
import { MicIcon } from "../components/icons";
import { meterPosition } from "../recorder/wav";
import { formatTime } from "../transcript/timeline";
import { browserCaptureDeps } from "./browserDeps";
import { MicCapture, type CaptureDeps, type CaptureSnapshot, type CaptureState, type CaptureTake } from "./micCapture";

const STATUS: Record<CaptureState, string> = {
  idle: "Not recording", requesting: "Waiting for the microphone…", recording: "Recording", stopping: "Finishing…", stopped: "Take ready", error: "Problem",
};

interface ViewProps {
  capture: CaptureSnapshot;
  onStart(): void;
  onStop(): void;
  onDiscard(): void;
  onRetry(): void;
}

export function CaptureView({ capture, onStart, onStop, onDiscard, onRetry }: ViewProps) {
  const { state, problem, take, elapsedSeconds, level } = capture;
  const position = meterPosition(level);
  return (
    <div className="punch-capture" role="group" aria-label="Microphone take">
      {problem && <Alert variant="error">{problem.message}</Alert>}
      <div className="punch-capture-row">
        <span className={`punch-capture-status${state === "recording" ? " punch-capture-live" : ""}`} role="status">{STATUS[state]}</span>
        <span role="timer" aria-label="Recorded time">{formatTime(elapsedSeconds)}</span>
        <div className="led" role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(position * 100)}>
          <div className="led-fill" style={{ clipPath: `inset(0 ${((1 - position) * 100).toFixed(1)}% 0 0)` }} />
        </div>
      </div>
      <div className="punch-capture-row">
        {state === "idle" && <Button onClick={onStart}><MicIcon /> Record take</Button>}
        {state === "recording" && <Button onClick={onStop}>Stop</Button>}
        {(state === "stopped" || state === "error") && <Button onClick={onRetry}><MicIcon /> {take ? "Record again" : "Try again"}</Button>}
        {(state === "requesting" || state === "recording" || take) && (
          <Button variant="secondary" onClick={onDiscard}>{state === "requesting" ? "Cancel" : "Discard"}</Button>
        )}
      </div>
    </div>
  );
}

interface Props {
  /** The browser's by default. Read once, when the controls appear. */
  deps?: CaptureDeps;
  /** Hears the take when there is one, and undefined when it is gone. */
  onTake?(take: CaptureTake | undefined): void;
}

export function CaptureControls({ deps, onTake }: Props) {
  const [used] = useState(() => deps ?? browserCaptureDeps());
  const controller = useRef<MicCapture | undefined>(undefined);
  const [capture, setCapture] = useState<CaptureSnapshot>({ state: "idle", elapsedSeconds: 0, level: 0 });
  // Made in an effect, so that each mount has its own and unmounting releases the microphone.
  useEffect(() => {
    const made = new MicCapture(used);
    controller.current = made;
    setCapture(made.snapshot());
    made.subscribe(setCapture);
    return () => made.dispose();
  }, [used]);

  const report = useRef(onTake);
  report.current = onTake;
  useEffect(() => { report.current?.(capture.take); }, [capture.take]);

  return (
    <CaptureView capture={capture}
      onStart={() => void controller.current?.start()}
      onStop={() => void controller.current?.stop()}
      onDiscard={() => void controller.current?.discard()}
      onRetry={() => void controller.current?.retry()} />
  );
}
