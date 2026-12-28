// Why a recording's captions are not up to date with its replaced passages: the takes still being
// transcribed, and the ones that could not be, each with a Retry. Nothing once the captions are ready.
import { ErrorState, Spinner } from "@readysetcloud/ui";
import type { CaptionSync } from "./captionSync";

export function CaptionStatus({ sync, retry }: { sync: CaptionSync; retry(replacementId: string): void }) {
  if (sync.captionsReady) return null;
  return (
    <div className="grid gap-2" role="group" aria-label="Captions">
      {sync.problems.map(({ kind, replacementId, message }) => (kind === "pending" || kind === "stale" ? (
        <p key={replacementId} className="job-state job-state-working" role="status"><Spinner /> <span>{message}</span></p>
      ) : (
        <ErrorState key={replacementId} heading="Captions are not up to date" message={message}
          action={kind === "failed" ? { label: "Retry", onClick: () => retry(replacementId) } : undefined} />
      )))}
    </div>
  );
}
