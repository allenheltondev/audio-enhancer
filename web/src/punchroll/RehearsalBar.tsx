// The rehearsal bar (#21): shows the target passage, a visible countdown while the lead-in plays,
// and Cancel / Retry / Done actions. Rendered once per track page when a rehearsal is active.
import { Button } from "@readysetcloud/ui";
import { AlertIcon, CloseIcon, RecordIcon, RestoreIcon } from "../components/icons";
import { formatTime } from "../transcript/timeline";
import type { RehearsalSnapshot } from "./rehearsal";

interface Props {
  snapshot: RehearsalSnapshot;
  cancel(): void;
  retry(): void;
  dismiss(): void;
}

export function RehearsalBar({ snapshot, cancel, retry, dismiss }: Props) {
  const { state, target, leadIn, countdownSeconds, problem } = snapshot;
  if (state === "idle") return null;

  const targetLabel = target
    ? `${formatTime(target.start)}–${formatTime(target.end)}${target.text ? ` · “${truncate(target.text)}”` : ""}`
    : undefined;

  return (
    <div className={`rehearsal-bar rehearsal-${state}`} role="region" aria-label="Re-record rehearsal">
      {state === "playing-lead-in" && (
        <>
          <span className="rehearsal-countdown" role="timer" aria-label={`Starting in ${countdownSeconds}`}>
            {countdownSeconds}
          </span>
          <span className="rehearsal-info">
            Listen… re-record <strong>{targetLabel}</strong> after the countdown.
            {leadIn && leadIn.editedDurationSeconds > 0 && (
              <span className="rehearsal-muted"> Lead-in {formatTime(leadIn.start)}–{formatTime(leadIn.end)}.</span>
            )}
          </span>
          <Button variant="ghost" size="sm" onClick={cancel}>Cancel</Button>
        </>
      )}
      {state === "ready" && (
        <>
          <RecordIcon size={16} />
          <span className="rehearsal-info">
            Ready to punch in at <strong>{targetLabel}</strong>.
          </span>
          <Button variant="ghost" size="sm" onClick={() => void retry()}><RestoreIcon size={14} /> Rehearse again</Button>
          <Button variant="ghost" size="sm" onClick={dismiss} aria-label="Dismiss"><CloseIcon size={14} /></Button>
        </>
      )}
      {state === "cancelled" && (
        <>
          <span className="rehearsal-info">Rehearsal cancelled{targetLabel ? ` for ${targetLabel}` : ""}.</span>
          <Button variant="ghost" size="sm" onClick={() => void retry()}><RestoreIcon size={14} /> Retry</Button>
          <Button variant="ghost" size="sm" onClick={dismiss} aria-label="Dismiss"><CloseIcon size={14} /></Button>
        </>
      )}
      {state === "error" && (
        <>
          <AlertIcon size={16} />
          <span className="rehearsal-info rehearsal-error" role="alert">
            {problem?.message ?? "The rehearsal could not start."}
          </span>
          {target && (
            <Button variant="ghost" size="sm" onClick={() => void retry()}><RestoreIcon size={14} /> Retry</Button>
          )}
          <Button variant="ghost" size="sm" onClick={dismiss} aria-label="Dismiss"><CloseIcon size={14} /></Button>
        </>
      )}
    </div>
  );
}

/** Long selections are truncated so the bar stays one line. */
function truncate(text: string, max = 60): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
