import { Button } from "@readysetcloud/ui";
import { formatTime } from "../transcript/timeline";
import type { RehearsalControls } from "./useRehearsal";

/** Shows the passage to re-record, the lead-in countdown, and Cancel / Retry. */
export function RehearsalPanel({ rehearsal }: { rehearsal: RehearsalControls }) {
  const { snapshot: s, problem: early } = rehearsal;
  const problem = early ?? s.problem;
  const target = s.target;
  const range = target ? `${formatTime(target.start)}–${formatTime(target.end)}` : undefined;
  return (
    <section className="rehearsal" role="region" aria-label="Re-record rehearsal"
      style={{ display: "flex", gap: "0.75rem", alignItems: "center", flexWrap: "wrap", padding: "0.5rem 1rem" }}>
      <div aria-live="polite" style={{ flex: 1, minWidth: 0 }}>
        {target && (
          <div>
            <strong>Re-record</strong> {range}
            {target.text && <> <span className="tl-muted">“{target.text.length > 80 ? `${target.text.slice(0, 80)}…` : target.text}”</span></>}
          </div>
        )}
        {s.state === "playing-lead-in" && <div>Playing the lead-in. Recording starts in {s.countdownSeconds}…</div>}
        {s.state === "ready" && <div>Lead-in finished. Ready to punch in.</div>}
        {s.state === "cancelled" && <div>Rehearsal cancelled.</div>}
        {problem && <div role="alert">{problem.message}</div>}
      </div>
      {s.state === "playing-lead-in" && (
        <span aria-hidden="true" style={{ fontSize: "1.75rem", fontVariantNumeric: "tabular-nums", minWidth: "2ch", textAlign: "center" }}>{s.countdownSeconds}</span>
      )}
      {s.state === "playing-lead-in" && <Button variant="secondary" size="sm" onClick={rehearsal.cancel}>Cancel</Button>}
      {s.state !== "playing-lead-in" && target && <Button variant="secondary" size="sm" onClick={rehearsal.retry}>Retry</Button>}
      {s.state !== "playing-lead-in" && <Button variant="ghost" size="sm" onClick={rehearsal.dismiss}>Close</Button>}
    </section>
  );
}
