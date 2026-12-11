// Export: render the saved edits to an MP3 or WAV (plus captions when there is a transcript) and download it.
import { useState } from "react";
import type { Cut, ExportFormat, ExportSource, Track } from "../api/types";
import type { ExportOptions } from "../api/useTrack";
import { cutsDigest } from "../transcript/cuts";
import type { SaveState } from "../transcript/useEdits";
import { AlertIcon, CheckIcon, DownloadIcon, Spinner } from "./icons";
import { formatDate } from "./TrackList";

interface Props {
  track: Track;
  /** The cut list as edited now, to tell whether the latest export still matches it. */
  cuts: readonly Cut[];
  saveState: SaveState;
  pending: boolean;
  error?: string;
  start(options: ExportOptions): void;
}

const SOURCE_NAMES: Record<ExportSource, string> = { enhanced: "enhanced", raw: "original" };

export function ExportPanel({ track, cuts, saveState, pending, error, start }: Props) {
  const latest = track.export;
  const enhanced = track.status === "ENHANCED";
  const [format, setFormat] = useState<ExportFormat>(latest?.format ?? "mp3");
  const [chosenSource, setSource] = useState<ExportSource>();
  const source = chosenSource ?? (enhanced ? "enhanced" : "raw");
  const running = latest?.status === "RUNNING";
  const outdated = !!latest && latest.cutsDigest !== cutsDigest(cuts);
  // The export renders the edits saved on the server, so wait for the latest ones to land.
  const unsaved = saveState === "saving" || saveState === "failed";
  const base = track.filename.replace(/\.[^.]*$/, "");
  const what = latest && `${latest.format.toUpperCase()} from the ${SOURCE_NAMES[latest.source]} audio`;

  return (
    <section className="export-panel" aria-label="Export">
      <div className="export-row">
        <h2><DownloadIcon /> Export</h2>
        <div className="segmented" role="radiogroup" aria-label="File format">
          {(["mp3", "wav"] as const).map((key) => (
            <button key={key} role="radio" aria-checked={format === key} className={format === key ? "on" : ""}
              disabled={running} onClick={() => setFormat(key)}>{key.toUpperCase()}</button>
          ))}
        </div>
        {enhanced && (
          <div className="segmented" role="radiogroup" aria-label="Audio to export">
            {(["enhanced", "raw"] as const).map((key) => (
              <button key={key} role="radio" aria-checked={source === key} className={source === key ? "on" : ""}
                disabled={running} onClick={() => setSource(key)}>{key === "enhanced" ? "Enhanced" : "Original"}</button>
            ))}
          </div>
        )}
        <button className={`button ${!latest || outdated || latest.status === "FAILED" ? "primary" : ""}`} disabled={pending || running || unsaved}
          title={unsaved ? "Waiting for your edits to save" : undefined}
          onClick={() => start(enhanced ? { format, source } : { format })}>
          {pending || running ? <Spinner /> : <DownloadIcon />} {!latest || running ? "Export" : latest.status === "FAILED" ? "Try again" : "Export again"}
        </button>
      </div>

      {!latest ? (
        <p className="job-state">
          Download the edited recording{track.transcriptStatus === "READY" ? ", with captions," : ""} as one file. It includes your edits as they are when you start it.
        </p>
      ) : running ? (
        <p className="job-state working" role="status">
          <Spinner /> <span><strong>Exporting {what}.</strong> {outdated
            ? "Edits you made after starting are not in it; export again when it finishes."
            : "Long recordings can take a few minutes."}</span>
        </p>
      ) : latest.status === "FAILED" ? (
        <p className="job-state failed" role="status"><AlertIcon /> <span>The export failed. Trying again often works.</span></p>
      ) : (
        <>
          <p className="job-state done" role="status">
            <CheckIcon /> <span>{what}, started {formatDate(latest.startedAt).replace(/^Just now$/, "just now")}.
              {outdated && <strong className="export-outdated"> Your edits have changed since, so it does not include them. Export again to update it.</strong>}</span>
          </p>
          <div className="export-links">
            {latest.audioUrl && <a className="button" href={latest.audioUrl} download={`${base}-edited.${latest.format}`}><DownloadIcon /> Download audio</a>}
            {latest.captionsUrl && <a className="button" href={latest.captionsUrl} download={`${base}.srt`}><DownloadIcon /> Download captions</a>}
          </div>
        </>
      )}
      {saveState === "failed" && <p className="job-error">Your latest edits did not save. Retry saving them before exporting.</p>}
      {error && <p className="job-error" role="alert">{error}</p>}
    </section>
  );
}
