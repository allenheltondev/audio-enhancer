// The rehearsal, docked above the player: the passage to re-record, the countdown to it, and
// Cancel, Retry and Close. Escape cancels, or closes when nothing is playing.
import { useEffect, useRef } from "react";
import { Button } from "@readysetcloud/ui";
import { preciseTime } from "../timeline/geometry";
import type { RehearsalSnapshot, Selection } from "./rehearsal";

interface Props {
  selection: Selection;
  snapshot: RehearsalSnapshot;
  retry(): void;
  cancel(): void;
  close(): void;
}

export function RehearsalPanel({ selection, snapshot, retry, cancel, close }: Props) {
  const { state, countdownSeconds, leadIn, problem } = snapshot;
  const playing = state === "playing-lead-in";
  const primary = useRef<HTMLSpanElement>(null);
  // The control that opened this is gone with the text selection: hand the keyboard to the panel.
  useEffect(() => { primary.current?.querySelector("button")?.focus({ preventScroll: true }); }, [selection]);

  const status = playing ? "Playing the lead-in. The passage starts when the countdown ends."
    : state === "ready" ? (leadIn?.editedDurationSeconds ? "Now: say the passage." : "No audio comes before this passage. Say it when you are ready.")
    : state === "cancelled" ? "Rehearsal cancelled."
    : problem?.message;

  return (
    <section className="rehearsal" aria-label="Re-record rehearsal"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        if (playing) cancel();
        else close();
      }}>
      <div className="rehearsal-inner">
        <div className={`rehearsal-count rehearsal-count-${state}`}>
          {playing ? <span role="timer" aria-label="Seconds until the passage">{countdownSeconds}</span>
            : <span aria-hidden="true">{state === "ready" ? "Go" : "–"}</span>}
        </div>
        <div className="rehearsal-body">
          <p className="rehearsal-title">Re-record <span className="rehearsal-time">{preciseTime(selection.start)}–{preciseTime(selection.end)}</span></p>
          <p className="rehearsal-target">{selection.text ? <q>{selection.text}</q> : "No transcript for this passage."}</p>
          <p className={`rehearsal-status${state === "error" ? " rehearsal-error" : ""}`} role={state === "error" ? "alert" : "status"}>{status}</p>
        </div>
        <div className="rehearsal-actions">
          <span ref={primary}>
            {playing ? <Button variant="secondary" size="sm" onClick={cancel}>Cancel</Button>
              : <Button variant="secondary" size="sm" onClick={retry}>Retry</Button>}
          </span>
          <Button variant="ghost" size="sm" onClick={close}>Close</Button>
        </div>
      </div>
    </section>
  );
}
