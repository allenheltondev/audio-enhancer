// The rehearsal panel (#21): shows the target passage, the visible countdown while the lead-in
// plays, and cancel/retry. Rendered above the player dock while a rehearsal is running or waiting.
import { Button } from "@readysetcloud/ui";
import { AlertIcon, CloseIcon, MicIcon, RestoreIcon } from "../components/icons";
import type { RehearsalSnapshot } from "./rehearsal";

interface Props {
  snapshot: RehearsalSnapshot;
  cancel(): void;
  retry(): void;
  dismiss(): void;
}

/** 4.2 -> "4.2s". */
const seconds = (x: number) => `${Math.round(x * 10) / 10}s`;

export function RehearsalPanel({ snapshot, cancel, retry, dismiss }: Props) {
  const { state, target, leadIn, countdownSeconds, problem } = snapshot;
  if (state === "idle") return null;

  return (
    <div className={`rehearsal rehearsal-${state}`} role="region" aria-label="Re-record rehearsal">
      <div className="rehearsal-main">
        {state === "playing-lead-in" && (
          <>
            <span className="rehearsal-countdown" role="timer" aria-label={`Starting in ${countdownSeconds}`}>
              {countdownSeconds}
            </span>
            <span className="rehearsal-status">
              <strong>Get ready.</strong> Re-recording {target?.text ? <>“{truncate(target.text)}”</> : "this passage"}
              {leadIn && leadIn.editedDurationSeconds > 0 ? ` in ${seconds(leadIn.editedDurationSeconds)}` : ""}.
            </span>
          </>
        )}
        {state === "ready" && (
          <span className="rehearsal-status rehearsal-ready">
            <MicIcon size={16} /> <strong>Ready.</strong> Start reading
            {target?.text ? <> from “{truncate(target.text)}”</> : " the passage"}.
          </span>
        )}
        {state === "cancelled" && (
          <span className="rehearsal-status">Rehearsal cancelled.</span>
        )}
        {state === "error" && (
          <span className="rehearsal-status rehearsal-error" role="alert">
            <AlertIcon size={16} /> {problem?.message ?? "The rehearsal could not start."}
          </span>
        )}
      </div>
      <div className="rehearsal-actions">
        {state === "playing-lead-in" && (
          <Button variant="ghost" size="sm" onClick={cancel}><CloseIcon size={14} /> Cancel</Button>
        )}
        {(state === "cancelled" || state === "error" || state === "ready") && (
          <Button variant="ghost" size="sm" onClick={retry}><RestoreIcon size={14} /> Retry</Button>
        )}
        {state !== "playing-lead-in" && (
          <Button variant="ghost" size="sm" onClick={dismiss} aria-label="Dismiss"><CloseIcon size={14} /></Button>
        )}
      </div>
    </div>
  );
}

/** The target text, shortened to one line. */
function truncate(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
