// Why the captions do not have the replaced passages in them yet: takes still being transcribed, takes
// whose transcription failed or is out of date, each with a retry, and replacements to change first.
// Shows nothing once the captions are ready.
import { Alert, Button, Spinner } from "@readysetcloud/ui";
import type { CaptionSync } from "./captionSync";

interface Props {
  captions: CaptionSync;
  /** Transcribes a replacement's take again. */
  retry(replacementId: string): void;
}

export function CaptionStatus({ captions, retry }: Props) {
  if (captions.captionsReady) return null;
  return (
    <div className="grid gap-2" role="group" aria-label="Captions">
      {captions.problems.map(({ kind, replacementId, message }) => (kind === "pending" ? (
        <p key={`${kind}:${replacementId}`} className="job-state job-state-working" role="status"><Spinner /><span>{message}</span></p>
      ) : (
        <Alert key={`${kind}:${replacementId}`} variant="error" className="flex flex-wrap items-center justify-between gap-2">
          <span>{message}</span>
          {/* Transcribing again settles nothing for passages that overlap or have no usable range. */}
          {(kind === "failed" || kind === "stale") && <Button variant="secondary" size="sm" onClick={() => retry(replacementId)}>Retry</Button>}
        </Alert>
      )))}
    </div>
  );
}
