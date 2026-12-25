// The inspection's card on the track page: start a scan, watch or cancel it, and see how much it found.
// There is one button at a time, always in the same place, so the keyboard stays on it from Scan to
// Cancel to Retry.
import { Alert, Button, Card, Spinner, StatusBadge } from "@readysetcloud/ui";
import { AlertIcon, CheckIcon, InspectIcon } from "../components/icons";
import type { SourceKey } from "../player/usePlayer";
import type { EditorCheck } from "./checks";
import { MAX_FINDINGS_PER_CHECK, type Snapshot } from "./runner";
import type { Inspection } from "./useInspection";

/** "3 findings", or "1,000+ findings" when a check found as many as are kept, so there may be more. */
function countOf({ results, summary: { total } }: Snapshot): string {
  const full = Object.values(results).some((findings) => findings.length >= MAX_FINDINGS_PER_CHECK);
  return `${total.toLocaleString("en")}${full ? "+" : ""} finding${total === 1 ? "" : "s"}`;
}

/** What the checks look for: "clipping, long pauses, and filler words". */
const list = (checks: readonly EditorCheck[], type: Intl.ListFormatType = "conjunction") =>
  new Intl.ListFormat("en", { type }).format(checks.map((check) => check.label));

/** "level-change" -> "Level change". */
const nameOf = (category: string) => category.charAt(0).toUpperCase() + category.slice(1).replaceAll("-", " ");

/** The inspection as one of the steps in the row at the top of the page. */
export function inspectionChip({ status, snapshot }: Pick<Inspection, "status" | "snapshot">): { tone: "working" | "done" | "error" | "idle"; label: string } {
  switch (status) {
    case "none": return { tone: "idle", label: "Not inspected" };
    case "outdated": return { tone: "idle", label: "Inspection out of date" };
    case "running": return { tone: "working", label: "Inspecting" };
    case "cancelled": return { tone: "idle", label: "Inspection canceled" };
    case "error": return { tone: "error", label: "Inspection failed" };
    case "done":
      if (snapshot.summary.partial) return { tone: "error", label: "Inspection incomplete" };
      return snapshot.summary.total ? { tone: "idle", label: countOf(snapshot) } : { tone: "done", label: "No problems found" };
  }
}

/** What the card says: an icon, if any, and a sentence or two. */
function message({ status, checks, snapshot }: Inspection, source: SourceKey): [React.ReactNode, React.ReactNode] {
  const { total, partial } = snapshot.summary;
  switch (status) {
    case "none": {
      // Whatever is running then is a scan of the other audio, and only the latest scan is kept.
      const other = source === "enhanced" ? "original" : "enhanced";
      return [null, `Scan the ${source} audio, with your edits, for ${list(checks)}.${snapshot.state === "running" ? ` This stops the scan of the ${other} audio.` : ""}`];
    }
    case "outdated":
      return [null, "The words or edits changed since the last scan. Scan again to see what is left."];
    case "running":
      return [<Spinner />, <><strong>Scanning the {source} audio</strong> for {list(checks)}. You can keep listening; an edit stops the scan.</>];
    case "cancelled":
      return [null, <><strong>Scan canceled.</strong>{total > 0 && ` ${countOf(snapshot)} up to then.`}</>];
    case "error":
      return [null, <><strong>The scan failed.</strong> None of its checks could finish.</>];
    case "done":
      if (total) return [<AlertIcon />, <><strong>{countOf(snapshot)}</strong> in the {source} audio, with your edits.</>];
      if (partial) return [null, `The checks that finished found nothing in the ${source} audio.`];
      return [<CheckIcon />, <><strong>No problems found</strong> in the {source} audio, with your edits. It was checked for {list(checks)}.</>];
  }
}

export function InspectionPanel({ inspection, source = "original" }: { inspection: Inspection; source?: SourceKey }) {
  const { status, checks, snapshot, ready } = inspection;
  const { summary, failedChecks, progress } = snapshot;
  const running = status === "running";
  const failed = status === "done" || status === "error" ? checks.filter(({ id }) => failedChecks.includes(id)) : [];
  const clean = status === "done" && !summary.total && !summary.partial;
  const kinds = status === "done" || status === "cancelled" ? Object.entries(summary.byCategory) : [];
  const [icon, text] = message(inspection, source);
  const [label, act] = running ? ["Cancel", inspection.cancel]
    : failed.length ? ["Retry", inspection.retry]
    : [status === "none" ? "Scan" : "Scan again", inspection.scan];
  const waiting = act === inspection.scan && !ready;

  return (
    <Card className="job" role="region" aria-label="Inspection">
      <h2 className="card-title job-title"><InspectIcon /> Inspection</h2>
      <p className={`job-state${running ? " job-state-working" : clean ? " job-state-done" : ""}`} role="status">{icon}<span>{text}</span></p>
      {running && (
        <div className="progress w-full" role="progressbar" aria-label="Scan progress" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
          <div className="bg-primary-600" style={{ transform: `scaleX(${progress})` }} />
        </div>
      )}
      {kinds.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label="Findings by kind">
          {kinds.map(([category, n]) => <li key={category}><StatusBadge role="none">{nameOf(category)} <strong>{n.toLocaleString("en")}</strong></StatusBadge></li>)}
        </ul>
      )}
      {failed.length > 0 && (
        <Alert variant="error">Couldn't check for {list(failed, "disjunction")}.{status === "done" && " Retry runs only what failed."}</Alert>
      )}
      <Button variant={running || (status === "done" && !failed.length) ? "secondary" : "primary"} onClick={act}
        disabled={waiting} title={waiting ? "Waiting for the audio to load" : undefined}>{label}</Button>
    </Card>
  );
}
