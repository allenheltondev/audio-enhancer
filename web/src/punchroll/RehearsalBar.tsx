// The open rehearsal, docked above the player: the passage, the countdown to it, cancel and retry.
import { Button } from "@readysetcloud/ui";
import { preciseTime } from "../timeline/geometry";
import type { RehearsalSnapshot } from "./rehearsal";

interface Props {
  rehearsal: RehearsalSnapshot;
  retry(): void;
  cancel(): void;
  close(): void;
}

export function RehearsalBar({ rehearsal, retry, cancel, close }: Props) {
  const { state, target, leadIn, countdownSeconds, problem } = rehearsal;
  const playing = state === "playing-lead-in";
  const status = playing ? "Lead-in playing. Your line starts in"
    : state === "ready" ? (leadIn?.editedDurationSeconds ? "Your line starts now." : "No audio comes before this passage, so there is no lead-in. Your line starts now.")
    : state === "cancelled" ? "Cancelled."
    : problem?.message;
  return (
    <section className="rehearsal" role="region" aria-label="Re-record rehearsal">
      <div className="rehearsal-inner">
        <div className="rehearsal-target">
          <strong>Re-record</strong>
          {target && (
            <>
              {target.text && <q title={target.text}>{target.text}</q>}
              <span className="rehearsal-time">{preciseTime(target.start)}–{preciseTime(target.end)}</span>
            </>
          )}
        </div>
        <p className={`rehearsal-status rehearsal-${state}`} role={state === "error" ? "alert" : "status"}>
          {status}
          {/* Read out by its label once; the digits changing are not announced. */}
          {playing && <span className="rehearsal-count" role="timer" aria-live="off" aria-label={`${countdownSeconds} seconds`}>{countdownSeconds}</span>}
        </p>
        <div className="rehearsal-actions">
          {playing
            ? <Button variant="secondary" size="sm" onClick={cancel}>Cancel</Button>
            : (
              <>
                {target && <Button variant="secondary" size="sm" onClick={retry}>Retry</Button>}
                <Button variant="ghost" size="sm" onClick={close}>Close</Button>
              </>
            )}
        </div>
      </div>
    </section>
  );
}
