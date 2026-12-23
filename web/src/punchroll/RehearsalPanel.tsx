// Shows the passage to re-record, the lead-in countdown, and Cancel / Try again.
import { Alert, Button } from "@readysetcloud/ui";
import { preciseTime } from "../timeline/geometry";
import type { RehearsalSnapshot } from "./rehearsal";

interface Props { snapshot: RehearsalSnapshot; retry(): void; cancel(): void; close(): void }

export function RehearsalPanel({ snapshot: s, retry, cancel, close }: Props) {
  if (s.state === "idle") return null;
  const target = s.target;
  return (
    <section className="rehearsal status-panel" aria-label="Re-record rehearsal">
      {target && (
        <p className="rehearsal-target">
          Re-recording {preciseTime(target.start)}–{preciseTime(target.end)}
          {target.text ? <>: <q>{target.text}</q></> : null}
        </p>
      )}
      <div role="status" aria-live="polite">
        {s.state === "playing-lead-in" && (
          <p>Playing the lead-in. Recording starts in <strong className="rehearsal-count">{s.countdownSeconds}</strong></p>
        )}
        {s.state === "ready" && <p>Lead-in done. Ready to record.</p>}
        {s.state === "cancelled" && <p>Rehearsal cancelled.</p>}
      </div>
      {s.state === "error" && s.problem && <Alert variant="error">{s.problem.message}</Alert>}
      <div className="rehearsal-actions">
        {s.state === "playing-lead-in" && <Button variant="secondary" size="sm" onClick={cancel}>Cancel</Button>}
        {s.state !== "playing-lead-in" && target && <Button variant="secondary" size="sm" onClick={retry}>{s.state === "ready" ? "Rehearse again" : "Try again"}</Button>}
        {s.state !== "playing-lead-in" && <Button variant="ghost" size="sm" onClick={close}>Close</Button>}
      </div>
    </section>
  );
}
