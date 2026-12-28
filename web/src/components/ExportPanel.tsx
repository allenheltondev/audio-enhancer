// Export: render the saved edits to an MP3 or WAV (plus captions when there is a transcript) and download it.
import { useEffect, useMemo, useState } from "react";
import { Alert, Button, Card, SegmentedControl, Spinner } from "@readysetcloud/ui";
import type { Cut, ExportFormat, ExportSource, Insert, Replacement, Track } from "../api/types";
import type { ExportOptions } from "../api/useTrack";
import { planExport } from "../punchroll/exportPlan";
import { editsDigest } from "../transcript/cuts";
import { formatTime } from "../transcript/timeline";
import type { SaveState } from "../transcript/useEdits";
import { CheckIcon, DownloadIcon, LinkIcon, UploadIcon } from "./icons";
import { formatDate } from "./TrackList";

interface Props {
  track: Track;
  /** The edits as they are now, to tell whether the latest export still matches them. */
  cuts: readonly Cut[];
  inserts: readonly Insert[];
  replacements: readonly Replacement[];
  /** The recording's length in seconds, 0 until the player knows it. */
  duration: number;
  saveState: SaveState;
  pending: boolean;
  error?: string;
  start(options: ExportOptions): void;
  publish(): void;
  publishPending: boolean;
  publishError?: string;
}

const SOURCE_NAMES: Record<ExportSource, string> = { enhanced: "enhanced", raw: "original" };

export function ExportPanel({ track, cuts, inserts, replacements, duration, saveState, pending, error, start, publish, publishPending, publishError }: Props) {
  const latest = track.export;
  const enhanced = track.status === "ENHANCED";
  const [format, setFormat] = useState<ExportFormat>(latest?.format ?? "mp3");
  const [chosenSource, setSource] = useState<ExportSource>();
  const source = chosenSource ?? (enhanced ? "enhanced" : "raw");
  const running = latest?.status === "RUNNING";
  const digest = editsDigest(cuts, inserts, replacements);
  const outdated = !!latest && latest.cutsDigest !== digest;
  const plan = useMemo(() => planExport({ duration, format, source, cuts, inserts, replacements }), [duration, format, source, cuts, inserts, replacements]);
  /** Why the worker would turn these edits down: starting the export is no use until that is put right. */
  const refused = plan?.ok === false ? plan.message : undefined;
  // The export renders the edits saved on the server, so wait for the latest ones to land.
  const unsaved = saveState === "saving" || saveState === "failed";
  const base = track.filename.replace(/\.[^.]*$/, "");
  const what = latest && `${latest.format.toUpperCase()} from the ${SOURCE_NAMES[latest.source]} audio`;

  return (
    <Card className="export-panel" role="region" aria-label="Export">
      <div className="export-row">
        <h2 className="card-title job-title mr-auto"><DownloadIcon /> Export</h2>
        <SegmentedControl aria-label="File format" value={format} onChange={setFormat}
          options={(["mp3", "wav"] as const).map((key) => ({ value: key, label: key.toUpperCase(), disabled: running }))} />
        {enhanced && (
          <SegmentedControl aria-label="Audio to export" value={source} onChange={setSource}
            options={(["enhanced", "raw"] as const).map((key) => ({ value: key, label: key === "enhanced" ? "Enhanced" : "Original", disabled: running }))} />
        )}
        <Button variant={!latest || outdated || latest.status === "FAILED" ? "primary" : "secondary"}
          loading={pending || running} disabled={unsaved || !!refused}
          title={unsaved ? "Waiting for your edits to save" : refused}
          onClick={() => start(enhanced ? { format, source } : { format })}>
          {!(pending || running) && <DownloadIcon />} {!latest || running ? "Export" : latest.status === "FAILED" ? "Try again" : "Export again"}
        </Button>
      </div>

      {refused ? <Alert variant="error">{refused}</Alert> : plan?.ok && (
        <p className="job-state">
          Includes {replacements.length} re-recorded part{replacements.length === 1 ? "" : "s"}; the file comes to {formatTime(plan.outputDurationSeconds)}.
          {track.transcriptStatus === "READY" && ` The captions leave out what is said in ${replacements.length === 1 ? "it" : "them"}.`}
        </p>
      )}
      {!latest ? (
        <p className="job-state">
          Download the edited recording{track.transcriptStatus === "READY" ? ", with captions," : ""} as one file. It includes your edits as they are when you start it,
          is leveled to a standard listening loudness, and fills added pauses with the room's own background.
        </p>
      ) : running ? (
        <p className="job-state job-state-working" role="status">
          <Spinner /> <span><strong>Exporting {what}.</strong> {outdated
            ? "Edits you made after starting are not in it; export again when it finishes."
            : "Long recordings can take a few minutes."}</span>
        </p>
      ) : latest.status === "FAILED" ? (
        !refused && <Alert variant="error">The export failed. {latest.error ?? "Trying again often works."}</Alert>
      ) : (
        <>
          <p className="job-state job-state-done" role="status">
            <CheckIcon /> <span>{what}, started {formatDate(latest.startedAt).replace(/^Just now$/, "just now")}.
              {outdated && <strong className="text-warning-700"> Your edits have changed since, so it does not include them. Export again to update it.</strong>}</span>
          </p>
          <div className="flex flex-wrap gap-2">
            {latest.audioUrl && <a className="btn btn-secondary btn-sm" href={latest.audioUrl} download={`${base}-edited.${latest.format}`}><DownloadIcon /> Download audio</a>}
            {latest.captionsUrl && <a className="btn btn-secondary btn-sm" href={latest.captionsUrl} download={`${base}.srt`}><DownloadIcon /> Download captions</a>}
          </div>
        </>
      )}
      {track.publishEnabled && (
        <Publish track={track} outdated={!!track.publication?.cutsDigest && track.publication.cutsDigest !== digest}
          disabled={unsaved || (running && track.publication?.status !== "PENDING")} pending={publishPending} error={publishError} publish={publish} />
      )}
      {saveState === "failed" && <Alert variant="error">Your latest edits did not save. Retry saving them before exporting.</Alert>}
      {error && <Alert variant="error">{error}</Alert>}
    </Card>
  );
}

/** Publish: the edited recording as a public MP3 named after the linked post, in the bucket the site reads from. */
function Publish({ track, outdated, disabled, pending, error, publish }: {
  track: Track; outdated: boolean; disabled: boolean; pending: boolean; error?: string; publish(): void;
}) {
  const publication = track.publication;
  const waiting = publication?.status === "PENDING";
  const done = publication?.status === "DONE";
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const name = track.publishName;
  return (
    <div className="publish" role="group" aria-label="Publish">
      <div className="export-row">
        <p className="job-state mr-auto">
          {!track.post ? "Link the blog post this recording narrates to publish it: the file is named after the post."
            : !name ? "The linked post has no slug to name the file after. Link the post again."
            : waiting ? <span role="status" className="job-state-working"><Spinner /> <strong>Publishing {publication.name}.</strong> The MP3 is being rendered first.</span>
            : done ? <><CheckIcon /> <span>Published as <strong>{publication.name}</strong> {formatDate(publication.publishedAt!).replace(/^Just now$/, "just now")}.
              {outdated && <strong className="text-warning-700"> Your edits have changed since. Publish again to replace it.</strong>}</span></>
            : <span>Publish the edited recording as a public MP3 named <strong>{name}</strong>.</span>}
        </p>
        <Button variant={done && !outdated ? "secondary" : "primary"} loading={pending || waiting} disabled={disabled || !name}
          title={disabled ? "Waiting for your edits to save or the running export to finish" : undefined} onClick={publish}>
          {!(pending || waiting) && <UploadIcon />} {done ? "Publish again" : "Publish"}
        </Button>
      </div>
      {done && publication.url && (
        <div className="publish-url">
          <LinkIcon />
          <a href={publication.url} target="_blank" rel="noreferrer">{publication.url}</a>
          <Button variant="ghost" size="sm" onClick={() => { void navigator.clipboard.writeText(publication.url!).then(() => setCopied(true)); }}>
            {copied ? "Copied" : "Copy link"}
          </Button>
        </div>
      )}
      {publication?.status === "FAILED" && <Alert variant="error">{publication.error ?? "Publishing failed."}</Alert>}
      {error && <Alert variant="error">{error}</Alert>}
    </div>
  );
}
