import { useEffect, useMemo } from "react";
import type { ApiClient, Track } from "../api/types";
import { useTrack, useTranscript, type Action } from "../api/useTrack";
import { PlayerBar } from "../player/PlayerBar";
import { usePlayer } from "../player/usePlayer";
import { findWordIndex } from "../transcript/timeline";
import { TranscriptView } from "../transcript/TranscriptView";
import { AlertIcon, BackIcon, CheckIcon, SparkleIcon, Spinner, TextIcon } from "./icons";
import { formatDate } from "./TrackList";

export function TrackPage({ api, trackId }: { api: ApiClient; trackId: string }) {
  const { track, loadError, reload, run, pending, actionError } = useTrack(api, trackId);
  const transcript = useTranscript(api, track, reload);
  const player = usePlayer({ original: track?.rawUrl, enhanced: track?.enhancedUrl }, { onExpired: () => void reload() });
  const words = transcript.transcript?.words;
  const activeIndex = useMemo(() => (words ? findWordIndex(words, player.time) : -1), [words, player.time]);

  // Space plays and pauses, unless focus is on something that uses the key itself.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== " " || e.repeat) return;
      if ((e.target as HTMLElement).closest("button, input, textarea, select, a, [contenteditable]")) return;
      e.preventDefault();
      player.toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [player.toggle]);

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
              <TranscribeCard track={track} pending={!!pending.transcribe} error={actionError.transcribe} run={run} />
            </div>

            {track.transcriptStatus === "READY" && (
              transcript.error ? (
                <div className="empty"><AlertIcon /> {transcript.error} <button className="link-button" onClick={transcript.retry}>Retry</button></div>
              ) : words ? (
                words.length ? (
                  <TranscriptView words={words} activeIndex={activeIndex} playing={player.playing}
                    onWordClick={(i) => player.seek(words[i]!.start)} />
                ) : <div className="empty">No speech was found in this recording.</div>
              ) : <TranscriptSkeleton />
            )}
            {track.transcriptStatus === "TRANSCRIBING" && <TranscriptSkeleton />}
          </>
        )}
      </main>
      <audio ref={player.audioRef} preload="auto" />
      <PlayerBar player={player} available={{ original: !!track?.rawUrl, enhanced: !!track?.enhancedUrl }}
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

function TranscribeCard({ track, pending, error, run }: CardProps) {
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
        <p className="job-state done"><CheckIcon /> <span>Ready. Click any word to jump to it.</span></p>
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

function TranscriptSkeleton() {
  return (
    <div className="transcript" aria-hidden="true">
      {[92, 100, 76, 0, 88, 64].map((width, i) => (
        width ? <div key={i} className="line skeleton" style={{ width: `${width}%` }} /> : <div key={i} className="gap" />
      ))}
    </div>
  );
}
