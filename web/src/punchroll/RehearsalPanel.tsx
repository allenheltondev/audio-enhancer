// Shows the passage being re-recorded, the lead-in countdown, and Cancel / Retry (#21).
import { Button } from "@readysetcloud/ui";
import type { RehearsalSnapshot } from "./rehearsal";

interface Props { snapshot: RehearsalSnapshot; cancel(): void; retry(): void; close(): void }

const fmt = (t: number) => `${t.toFixed(1)}s`;

export function RehearsalPanel({ snapshot, cancel, retry, close }: Props) {
  const { state, target, leadIn, countdownSeconds, problem } = snapshot;
  if (state === "idle") return null;
  return (
    <section className="status-panel rehearsal" role="region" aria-label="Re-record rehearsal">
      {target && (
        <p className="rehearsal-target">
          Re-recording {fmt(target.start)}–{fmt(target.end)}{target.text ? <>: <q>{target.text}</q></> : null}
        </p>
      )}
      {state === "playing-lead-in" && (
        <p role="status" aria-live="polite">
          Playing the lead-in{leadIn ? ` (${fmt(leadIn.editedDurationSeconds)})` : ""}. Punch in in <strong className="rehearsal-countdown">{countdownSeconds}</strong>
        </p>
      )}
      {state === "ready" && <p role="status">{leadIn && leadIn.editedDurationSeconds > 0 ? "Lead-in finished. " : "This passage starts the track, so there is no lead-in. "}Ready to record.</p>}
      {state === "cancelled" && <p role="status">Rehearsal cancelled.</p>}
      {state === "error" && <p role="alert">{problem?.message ?? "The rehearsal could not start."}</p>}
      <div className="rehearsal-actions">
        {state === "playing-lead-in" && <Button variant="secondary" size="sm" onClick={cancel}>Cancel</Button>}
        {state !== "playing-lead-in" && target && <Button variant="secondary" size="sm" onClick={retry}>{state === "ready" ? "Rehearse again" : "Retry"}</Button>}
        {state !== "playing-lead-in" && <Button variant="ghost" size="sm" onClick={close}>Close</Button>}
      </div>
    </section>
  );
}
