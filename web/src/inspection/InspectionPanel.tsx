// The inspection's card on the track page: start, cancel or retry a scan, and a summary of what it found.
// The scan belongs to the page (useInspection), not to this card, so closing the card does not stop it.
import { Alert, Badge, Button, Card, Spinner } from "@readysetcloud/ui";
import { AlertIcon, CheckIcon, ScanIcon } from "../components/icons";
import { CATEGORY_LABEL, CHECKS } from "./checks";
import { MAX_FINDINGS_PER_CHECK, type Snapshot } from "./runner";
import type { Inspection } from "./useInspection";

const issues = (n: number) => `${n.toLocaleString()} issue${n === 1 ? "" : "s"}`;
const percent = (progress: number) => Math.floor(progress * 100);
const lookedFor = new Intl.ListFormat("en").format(CHECKS.map((check) => check.label));

/** The chip that opens the card: where the scan is, in a word or two. */
export function inspectionChip({ state, progress, summary, stale }: Snapshot): { tone: "working" | "done" | "error" | "idle"; label: string } {
  if (state === "running") return { tone: "working", label: `Scanning ${percent(progress)}%` };
  if (state === "error") return { tone: "error", label: "Scan failed" };
  if (state !== "done") return { tone: "idle", label: stale ? "Scan again" : "Scan audio" };
  if (summary.total) return { tone: "idle", label: `${issues(summary.total)} found` };
  return summary.partial ? { tone: "error", label: "Scan incomplete" } : { tone: "done", label: "No issues found" };
}

export function InspectionPanel({ inspection: { snapshot, source, ready, failures, scan, cancel, retry } }: { inspection: Inspection }) {
  const { state, progress, results, summary, stale } = snapshot;
  const { total, byCategory } = summary;
  const capped = Object.values(results).some((found) => found.length >= MAX_FINDINGS_PER_CHECK);
  return (
    <Card className="job" role="region" aria-label="Inspection">
      <h2 className="card-title job-title"><ScanIcon /> Inspection</h2>
      {state === "running" ? (
        <>
          <p className="job-state job-state-working" role="status">
            <Spinner /> <span><strong>Scanning the {source} audio.</strong> You can keep listening; an edit or a switch to the other audio stops the scan.</span>
          </p>
          <div className="progress mt-0 self-stretch" role="progressbar" aria-label="Scan progress" aria-valuenow={percent(progress)} aria-valuemin={0} aria-valuemax={100}>
            <div className="bg-primary-600" style={{ transform: `scaleX(${progress})` }} />
          </div>
          <Button variant="secondary" onClick={cancel}>Cancel</Button>
        </>
      ) : (
        <>
          {state === "idle" ? (
            <p className="job-state">{stale
              ? "The edits or the selected audio changed since the last scan, so its results were cleared."
              : `Check the ${source} audio for ${lookedFor}, as it plays with your edits.`}</p>
          ) : state === "cancelled" ? (
            <p className="job-state" role="status">Scan canceled.{total > 0 && ` The checks that had finished found ${issues(total)}.`}</p>
          ) : total > 0 ? (
            <p className="job-state" role="status"><AlertIcon /> <span><strong>{issues(total)} found</strong> in the {source} audio, as it plays with your edits.</span></p>
          ) : !summary.partial && (
            <p className="job-state job-state-done" role="status"><CheckIcon /> <span>No issues found in the {source} audio.</span></p>
          )}
          {total > 0 && (
            <ul className="flex flex-wrap gap-2" aria-label="Issues by kind">
              {Object.entries(byCategory).map(([category, count]) => (
                <li key={category}><Badge variant="warning">{CATEGORY_LABEL[category] ?? category}: {count.toLocaleString()}</Badge></li>
              ))}
            </ul>
          )}
          {capped && <p className="job-state">There may be more: a check stops counting at {MAX_FINDINGS_PER_CHECK.toLocaleString()}.</p>}
          {failures.map(({ label, reason }) => <Alert key={label} variant="error">Couldn't check for {label}: {reason}.</Alert>)}
          {failures.length > 0 ? <Button onClick={retry}>Retry</Button> : (
            <Button variant={state === "done" ? "secondary" : "primary"} disabled={!ready} title={ready ? undefined : "Waiting for the audio to load"} onClick={scan}>
              <ScanIcon /> {state === "idle" && !stale ? "Scan" : "Scan again"}
            </Button>
          )}
        </>
      )}
    </Card>
  );
}
