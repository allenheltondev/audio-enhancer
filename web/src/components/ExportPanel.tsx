// Export: render the saved edits to an MP3 or WAV (plus captions when there is a transcript) and download it.
import { useState } from "react";
import { Alert, Button, Card, SegmentedControl, Spinner } from "@readysetcloud/ui";
import type { Cut, ExportFormat, ExportSource, Insert, Track } from "../api/types";
import type { ExportOptions } from "../api/useTrack";
import { editsDigest } from "../transcript/cuts";
import type { SaveState } from "../transcript/useEdits";
import { CheckIcon, DownloadIcon } from "./icons";
import { formatDate } from "./TrackList";

interface Props {
  track: Track;
  /** The edits as they are now, to tell whether the latest export still matches them. */
  cuts: readonly Cut[];
  inserts: readonly Insert[];
  saveState: SaveState;
  pending: boolean;
  error?: string;
  start(options: ExportOptions): void;
}

const SOURCE_NAMES: Record<ExportSource, string> = { enhanced: "enhanced", raw: "original" };

export function ExportPanel({ track, cuts, inserts, saveState, pending, error, start }: Props) {
  const latest = track.export;
  const enhanced = track.status === "ENHANCED";
  const [format, setFormat] = useState<ExportFormat>(latest?.format ?? "mp3");
  const [chosenSource, setSource] = useState<ExportSource>();
  const source = chosenSource ?? (enhanced ? "enhanced" : "raw");
  const running = latest?.status === "RUNNING";
  const outdated = !!latest && latest.cutsDigest !== editsDigest(cuts, inserts);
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
          loading={pending || running} disabled={unsaved}
          title={unsaved ? "Waiting for your edits to save" : undefined}
          onClick={() => start(enhanced ? { format, source } : { format })}>
          {!(pending || running) && <DownloadIcon />} {!latest || running ? "Export" : latest.status === "FAILED" ? "Try again" : "Export again"}
        </Button>
      </div>

      {!latest ? (
        <p className="job-state">
          Download the edited recording{track.transcriptStatus === "READY" ? ", with captions," : ""} as one file. It includes your edits as they are when you start it.
        </p>
      ) : running ? (
        <p className="job-state job-state-working" role="status">
          <Spinner /> <span><strong>Exporting {what}.</strong> {outdated
            ? "Edits you made after starting are not in it; export again when it finishes."
            : "Long recordings can take a few minutes."}</span>
        </p>
      ) : latest.status === "FAILED" ? (
        <Alert variant="error">The export failed. Trying again often works.</Alert>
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
      {saveState === "failed" && <Alert variant="error">Your latest edits did not save. Retry saving them before exporting.</Alert>}
      {error && <Alert variant="error">{error}</Alert>}
    </Card>
  );
}
