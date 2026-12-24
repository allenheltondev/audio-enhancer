// The rehearsal in the bottom dock: the passage being re-recorded, the countdown to it, and Cancel,
// Retry and Close.
import { useEffect, useRef } from "react";
import { Button } from "@readysetcloud/ui";
import { CloseIcon, MicIcon, RestoreIcon } from "../components/icons";
import { preciseTime } from "../timeline/geometry";
import type { Snapshot } from "./rehearsal";

interface Props { snapshot: Snapshot; cancel(): void; retry(): void; close(): void }

export function RehearsalPanel({ snapshot, cancel, retry, close }: Props) {
  const { state, target, leadIn, countdownSeconds, problem } = snapshot;
  const playing = state === "playing-lead-in";
  const panel = useRef<HTMLElement>(null);
  // Keep the keyboard on the panel's main button: the button that opened it is gone.
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body || panel.current?.contains(active)) panel.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [state]);

  const status = state === "playing-lead-in" ? "Playing the lead-in. Come in when the count reaches zero."
    : state === "ready" ? (leadIn?.editedDurationSeconds ? "Punch in here." : "Punch in here. There is no audio before this passage to lead in with.")
    : state === "cancelled" ? "Rehearsal canceled."
    : problem?.message;

  return (
    <section ref={panel} className={`rehearsal rehearsal-${state}`} aria-label="Re-record rehearsal"
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); if (playing) cancel(); else close(); } }}>
      <div className="rehearsal-inner">
        {(playing || state === "ready") && (
          <span className="rehearsal-count" role="timer" aria-label="Seconds until the punch-in">{countdownSeconds}</span>
        )}
        <div className="rehearsal-text">
          {target && (
            <p className="rehearsal-target">
              <strong>Re-record</strong> {target.text ? <q>{target.text}</q> : "selected audio"}{" "}
              <span className="rehearsal-times">{preciseTime(target.start)}–{preciseTime(target.end)}</span>
            </p>
          )}
          <p className="rehearsal-status" role={state === "error" ? "alert" : "status"}>
            {status}
            {leadIn && leadIn.editedDurationSeconds > 0 && <span className="rehearsal-times"> Lead-in {Math.round(leadIn.editedDurationSeconds * 10) / 10}s</span>}
          </p>
        </div>
        <div className="rehearsal-actions">
          {playing ? (
            <Button variant="secondary" size="sm" onClick={cancel}>Cancel</Button>
          ) : (
            <>
              {target && <Button variant="secondary" size="sm" onClick={retry}><RestoreIcon /> Retry</Button>}
              <Button variant="ghost" size="sm" onClick={close} aria-label="Close rehearsal"><CloseIcon size={16} /> Close</Button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

/** For the buttons that start a rehearsal. */
export const RerecordLabel = () => <><MicIcon size={14} /> Re-record</>;
