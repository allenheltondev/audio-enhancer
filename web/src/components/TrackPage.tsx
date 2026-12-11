import { useCallback, useEffect, useMemo, useState } from "react";
import type { ApiClient, Track } from "../api/types";
import { useTrack, useTranscript, type Action } from "../api/useTrack";
import { PlayerBar } from "../player/PlayerBar";
import { usePlayer } from "../player/usePlayer";
import { findFillers } from "../transcript/cuts";
import { EditBar } from "../transcript/EditBar";
import { findWordIndex } from "../transcript/timeline";
import { TranscriptView } from "../transcript/TranscriptView";
import { useEdits } from "../transcript/useEdits";
import { ExportPanel } from "./ExportPanel";
import { AlertIcon, BackIcon, CheckIcon, PenIcon, SparkleIcon, Spinner, TextIcon } from "./icons";
import { formatDate } from "./TrackList";

export function TrackPage({ api, trackId }: { api: ApiClient; trackId: string }) {
  const { track, loadError, reload, run, pending, actionError, revertCorrections } = useTrack(api, trackId);
  const revertCorrection = useCallback((index: number) => revertCorrections([index]), [revertCorrections]);
  const transcript = useTranscript(api, track, reload);
  const words = transcript.transcript?.words;
  const edits = useEdits(api, trackId, words, track?.cuts);
  const player = usePlayer({ original: track?.rawUrl, enhanced: track?.enhancedUrl }, { onExpired: () => void reload(), cuts: edits.cuts });
  const activeIndex = useMemo(() => (words ? findWordIndex(words, player.time) : -1), [words, player.time]);
  const fillers = useMemo(() => (words ? findFillers(words) : []), [words]);
  const remainingFillers = fillers.filter((i) => !edits.deleted.has(i));
  const [notice, setNotice] = useState<string>();
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  // Space plays and pauses, unless focus is on something that uses the key itself.
  // Ctrl/Cmd+Z undoes an edit; Shift+Ctrl/Cmd+Z (or Ctrl+Y) redoes it.
  const { undo, redo } = edits;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return;
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (key === "z" || (key === "y" && !e.shiftKey))) {
        e.preventDefault();
        setNotice(undefined);
        if (key === "y" || e.shiftKey) redo();
        else undo();
        return;
      }
      if (e.key !== " " || e.repeat) return;
      if ((e.target as HTMLElement).closest("button, a")) return;
      e.preventDefault();
      player.toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [player.toggle, undo, redo]);

  return (
    <>
      <main className="page track-page">
        <a className="back" href="#/"><BackIcon /> All recordings</a>
        {loadError && !track ? (
          <div className="empty"><AlertIcon /> {loadError} <button className="link-button" onClick={() => void reload()}>Retry</button></div>
        ) : !track ? (
          <div className="title-skeleton skeleton" />
        ) : (
          <>
            <h1 className="track-title">{track.filename}</h1>
            <p className="track-meta">Uploaded {formatDate(track.createdAt).replace(/^Just now$/, "just now")}</p>

            <div className="jobs">
              <EnhanceCard track={track} pending={!!pending.enhance} error={actionError.enhance} run={run} />
              <TranscribeCard track={track} pending={!!pending.transcribe} error={actionError.transcribe} run={run}
                proofreadPending={!!(pending.proofread || pending.revertProofread)} proofreadError={actionError.proofread ?? actionError.revertProofread} />
            </div>

            {track.rawUrl && (
              <ExportPanel track={track} cuts={edits.cuts} saveState={edits.saveState}
                pending={!!pending.export} error={actionError.export} start={(options) => void run("export", options)} />
            )}

            {track.transcriptStatus === "READY" && (
              transcript.error ? (
                <div className="empty"><AlertIcon /> {transcript.error} <button className="link-button" onClick={transcript.retry}>Retry</button></div>
              ) : words ? (
                words.length ? (
                  <>
                    <EditBar canUndo={edits.canUndo} canRedo={edits.canRedo}
                      undo={() => { setNotice(undefined); undo(); }} redo={() => { setNotice(undefined); redo(); }}
                      fillers={remainingFillers.length} notice={notice}
                      removeFillers={() => {
                        if (edits.remove(remainingFillers)) {
                          setNotice(`Removed ${remainingFillers.length} filler word${remainingFillers.length > 1 ? "s" : ""}.`);
                        }
                      }}
                      saveState={edits.saveState} retrySave={edits.retrySave} />
                    <TranscriptView words={words} activeIndex={activeIndex} playing={player.playing} deleted={edits.deleted}
                      onWordClick={(i) => player.seek(words[i]!.start)} onRevert={revertCorrection}
                      onEdit={(action, first, last) => {
                        setNotice(undefined);
                        const range = Array.from({ length: last - first + 1 }, (_, k) => first + k);
                        if (action === "delete") edits.remove(range);
                        else edits.restore(range);
                      }} />
                  </>
                ) : <div className="empty">No speech was found in this recording.</div>
              ) : <TranscriptSkeleton />
            )}
            {track.transcriptStatus === "TRANSCRIBING" && <TranscriptSkeleton />}
          </>
        )}
      </main>
      <audio ref={player.audioRef} preload="auto" />
      <PlayerBar player={player} cuts={edits.cuts} available={{ original: !!track?.rawUrl, enhanced: !!track?.enhancedUrl }}
        enhancedHint={track?.status === "ENHANCING" ? "Enhancement is still running" : "Enhance this recording to compare"} />
    </>
  );
}

interface CardProps { track: Track; pending: boolean; error?: string; run(action: Action): void }

function EnhanceCard({ track, pending, error, run }: CardProps) {
  const button = (label: string) => (
    <button className="button primary" disabled={pending} onClick={() => run("enhance")}>
      {pending ? <Spinner /> : <SparkleIcon />} {label}
    </button>
  );
  return (
    <section className="job" aria-label="Enhancement">
      <h2><SparkleIcon /> Studio sound</h2>
      {track.status === "ENHANCING" ? (
        <p className="job-state working" role="status">
          <Spinner /> <span><strong>Enhancing.</strong> This can take several minutes, longer if a GPU has to start up first. You can leave this page and come back.</span>
        </p>
      ) : track.status === "ENHANCED" ? (
        <p className="job-state done"><CheckIcon /> <span>Enhanced. Switch between <em>Original</em> and <em>Enhanced</em> in the player to compare.</span></p>
      ) : track.status === "FAILED" ? (
        <>
          <p className="job-state failed"><AlertIcon /> <span>Enhancement failed. Trying again often works.</span></p>
          {button("Try again")}
        </>
      ) : (
        <>
          <p className="job-state">{track.rawUrl ? "Remove noise and room echo, and rebuild a fuller voice." : "Waiting for the upload to finish."}</p>
          {button("Enhance")}
        </>
      )}
      {error && <p className="job-error" role="alert">{error}</p>}
    </section>
  );
}

function TranscribeCard({ track, pending, error, run, proofreadPending, proofreadError }: CardProps & { proofreadPending: boolean; proofreadError?: string }) {
  const button = (label: string) => (
    <button className="button" disabled={pending} onClick={() => run("transcribe")}>
      {pending ? <Spinner /> : <TextIcon />} {label}
    </button>
  );
  const status = track.transcriptStatus;
  return (
    <section className="job" aria-label="Transcript">
      <h2><TextIcon /> Transcript</h2>
      {status === "TRANSCRIBING" ? (
        <p className="job-state working" role="status"><Spinner /> <span><strong>Transcribing.</strong> This usually takes a minute or two.</span></p>
      ) : status === "READY" ? (
        <>
          <p className="job-state done"><CheckIcon /> <span>Ready. Click any word to jump to it; select words and press Delete to cut them.</span></p>
          <Proofreading track={track} pending={proofreadPending} error={proofreadError} run={run} />
        </>
      ) : status === "FAILED" ? (
        <>
          <p className="job-state failed"><AlertIcon /> <span>Transcription failed.</span></p>
          {button("Try again")}
        </>
      ) : (
        <>
          <p className="job-state">Get a word-by-word transcript that follows along as you listen.</p>
          {button("Transcribe")}
        </>
      )}
      {error && <p className="job-error" role="alert">{error}</p>}
    </section>
  );
}

/** Proofreading's state under a READY transcript, with its actions. */
function Proofreading({ track, pending, error, run }: CardProps) {
  const status = track.proofreadStatus;
  const n = track.corrections;
  const again = <button className="link-button" disabled={pending} onClick={() => run("proofread")}>Proofread again</button>;
  return (
    <div className="proofread" aria-label="Proofreading">
      {status === "RUNNING" ? (
        <p className="job-state working" role="status">
          <Spinner /> <span><strong>Proofreading…</strong> Fixing names and terms Transcribe misheard. You can keep editing.</span>
        </p>
      ) : status === "DONE" ? (
        <>
          <p className="job-state" role="status">
            <PenIcon /> <span>{n
              ? <><strong>{n} correction{n > 1 ? "s" : ""}</strong>, underlined in the transcript. Hover one to see what Transcribe heard.</>
              : "Proofread: nothing needed correcting."}</span>
          </p>
          <div className="proofread-actions">
            {n > 0 && <button className="link-button" disabled={pending} onClick={() => run("revertProofread")}>Revert all</button>}
            {again}
          </div>
        </>
      ) : status === "FAILED" ? (
        <p className="job-state failed" role="status">
          <AlertIcon /> <span>Proofreading failed. <button className="link-button" disabled={pending} onClick={() => run("proofread")}>Try again</button></span>
        </p>
      ) : (
        <p className="job-state">
          <PenIcon /> <span>Fix misheard names and terms using the whole recording. <button className="link-button" disabled={pending}
            onClick={() => run("proofread")}>Proofread</button></span>
        </p>
      )}
      {error && <p className="job-error" role="alert">{error}</p>}
    </div>
  );
}

function TranscriptSkeleton() {
  return (
    <div className="transcript" aria-hidden="true">
      {[92, 100, 76, 0, 88, 64].map((width, i) => (
        width ? <div key={i} className="line skeleton" style={{ width: `${width}%` }} /> : <div key={i} className="gap" />
      ))}
    </div>
  );
}
