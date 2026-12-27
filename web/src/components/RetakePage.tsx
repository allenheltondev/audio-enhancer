// Record a passage of a recording again: punch and roll. The passage is on the page to read, with what is said
// around it, and the recorder is the console at the bottom of the window, as on the recording page. Every take
// can be played, trimmed and measured against the original, and one of them put in its place. The result is
// exported here, as a WAV with captions: the export worker does not know about takes.
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Card, Container, ErrorState, Skeleton, Spinner, StatusBadge } from "@readysetcloud/ui";
import type { ApiClient, Track, Word } from "../api/types";
import { useTrack, useTranscript } from "../api/useTrack";
import { wordsIn } from "../punchroll/retakeFiles";
import type { Comparison, Outcome, RetakeSnapshot, Span, Take } from "../punchroll/retakeWorkflow";
import { useRetake, type Retake } from "../punchroll/useRetake";
import { useRecorder, type Recorder } from "../recorder/useRecorder";
import { Waveform, type WaveformHandle } from "../recorder/Waveform";
import { retakeHref, trackHref } from "../router";
import { preciseTime } from "../timeline/geometry";
import { formatTime } from "../transcript/timeline";
import { seconds } from "../transcript/TranscriptView";
import { AlertIcon, BackIcon, CheckIcon, DownloadIcon, MicIcon, PauseIcon, PlayIcon, RestoreIcon, StopIcon } from "./icons";

/** How many words before and after the passage are shown, to read into it and out of it. */
const CONTEXT_WORDS = 12;
const textOf = (words: readonly Word[]) => words.map((word) => word.text).join(" ");
const nameOf = (index: number) => `Take ${index + 1}`;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function RetakePage({ api, trackId, start, end }: { api: ApiClient; trackId: string; start: number; end: number }) {
  const { track, loadError, reload } = useTrack(api, trackId);
  const { transcript, error: transcriptError, retry } = useTranscript(api, track, reload);
  const audio = useAudioLength(track?.rawUrl);
  const words = transcript?.words;
  const retake = useRetake(trackId, audio.seconds, words, start, end);
  const { snapshot } = retake;

  // Only what leaves nothing to show: when a later version of the words fails to load, the ones on screen stay.
  const again = (onClick: () => void) => ({ label: "Retry", onClick });
  const failure = loadError && !track ? { message: loadError, action: again(() => void reload()) }
    : transcriptError && !words ? { message: transcriptError, action: again(retry) }
    : audio.failed ? { message: "The recording's audio could not be loaded.", action: again(() => void reload()) }
    : track && track.transcriptStatus !== "READY" ? { message: "The recording has no transcript yet, and a passage is picked in the transcript." }
    : retake.refused ? { message: retake.refused } : undefined;
  const discard = () => window.confirm("Discard all takes? They can't be brought back.") && retake.startOver();

  return (
    <main>
      <Container className="page record-page">
        <a className="back-link" href={trackHref(trackId)}><BackIcon /> Back to the recording</a>
        <p className="record-kicker">Retake</p>
        <h1 className="page-title track-title">{track ? track.post?.title ?? track.filename : failure ? "Recording" : <Skeleton width="60%" height="2.25rem" />}</h1>
        {failure ? <ErrorState className="mt-4" heading="Can't retake this passage" {...failure} />
          : !snapshot || !track || !words ? <Skeleton className="mt-8" width="100%" height="8rem" />
          : retake.elsewhere ? <Elsewhere trackId={trackId} words={words} snapshot={snapshot} discard={discard} />
          : <Studio api={api} track={track} words={words} retake={retake} snapshot={snapshot} reload={() => void reload()} discard={discard} />}
      </Container>
    </main>
  );
}

/** The passage, its takes, what comes of them, and the recorder. The microphone is open for as long as this is on the page. */
function Studio({ api, track, words, retake, snapshot, reload, discard }: {
  api: ApiClient; track: Track; words: readonly Word[]; retake: Retake; snapshot: RetakeSnapshot; reload(): void; discard(): void;
}) {
  const recorder = useRecorder();
  const player = useStretchPlayer(reload); // links to the recording expire
  useEffect(() => { if (recorder.denied) retake.permissionDenied(recorder.problem); }, [recorder.denied, recorder.problem]);
  /** While a take is being recorded nothing plays: the microphone would hear it. */
  const recording = recorder.state === "recording";
  const passage = snapshot.selection!;
  return (
    <>
      <Passage words={words} passage={passage} playing={player.playing === "original"} silent={recording}
        play={() => player.toggle("original", track.rawUrl!, passage)} />
      {recorder.state === "blocked" && (
        <div className="record-blocked">
          <Alert variant="error" role="alert">
            {(recorder.denied && snapshot.problem?.message) || recorder.problem}{snapshot.takes.length > 0 && " The takes you have are still here."}
          </Alert>
          <Button onClick={recorder.retry}><MicIcon /> Try again</Button>
        </div>
      )}
      <Takes retake={retake} snapshot={snapshot} playing={player.playing} silent={recording} discard={() => { player.stop(); discard(); }}
        play={(take) => player.toggle(take.id, retake.takeUrl(take.id)!, take.trim)} />
      {snapshot.takes.length > 0 && <Result api={api} track={track} retake={retake} snapshot={snapshot} />}
      <audio ref={player.audioRef} {...player.events} />
      <TakeRecorder recorder={recorder} name={nameOf(snapshot.takes.length)} add={retake.add} starting={player.stop} />
    </>
  );
}

/** The passage as it is to be read, with a little of what is said around it, dimmed. */
function Passage({ words, passage, playing, silent, play }: { words: readonly Word[]; passage: Span; playing: boolean; silent: boolean; play(): void }) {
  const { start, end } = passage;
  const [before, inside, after] = useMemo(() => [
    words.filter((word) => word.end <= start).slice(-CONTEXT_WORDS), wordsIn(words, { start, end }), words.filter((word) => word.start >= end).slice(0, CONTEXT_WORDS),
  ], [words, start, end]);
  return (
    <>
      <article className="script retake-passage" aria-label="Passage">
        <p>
          {before.length > 0 && <span className="retake-around">… {textOf(before)} </span>}
          <mark>{textOf(inside)}</mark>
          {after.length > 0 && <span className="retake-around"> {textOf(after)} …</span>}
        </p>
      </article>
      <div className="export-row">
        <Button variant="secondary" size="sm" disabled={silent} onClick={play}>{playing ? <PauseIcon size={16} /> : <PlayIcon size={16} />} {playing ? "Stop" : "Play the original"}</Button>
        <span className="tl-muted">{preciseTime(start)} to {preciseTime(end)}, {seconds(end - start)}</span>
      </div>
    </>
  );
}

/** There is one retake per recording: takes of another passage have to be dealt with first. */
function Elsewhere({ trackId, words, snapshot, discard }: { trackId: string; words: readonly Word[]; snapshot: RetakeSnapshot; discard(): void }) {
  const passage = snapshot.selection!;
  const n = snapshot.takes.length;
  return (
    <div className="unfinished card" role="status">
      <span>This recording already has {n} take{n > 1 ? "s" : ""} of another passage: <q>{textOf(wordsIn(words, passage))}</q></span>
      <a className="btn btn-primary btn-sm" href={retakeHref(trackId, passage.start, passage.end)}>Go to {n > 1 ? "those takes" : "that take"}</a>
      <Button variant="ghost" size="sm" onClick={discard}>Discard and start here</Button>
    </div>
  );
}

function Takes({ retake, snapshot, playing, silent, play, discard }: {
  retake: Retake; snapshot: RetakeSnapshot; playing: string | undefined; silent: boolean; play(take: Take): void; discard(): void;
}) {
  const { takes, committedTakeId } = snapshot;
  const { saveState } = retake;
  return (
    <section className="takes" aria-label="Takes">
      <div className="export-row">
        <h2 className="card-title">Takes</h2>
        <span className="edit-status" role="status">
          {saveState === "saving" ? <><Spinner /> Saving…</>
            : saveState === "saved" ? <span className="edit-saved"><CheckIcon size={14} /> Saved in this browser</span>
            : saveState === "failed" && <span className="edit-failed"><AlertIcon size={14} /> Couldn't save. Export before you leave.</span>}
        </span>
        {takes.length > 0 && <Button variant="ghost" size="sm" onClick={discard}>Discard all</Button>}
      </div>
      {takes.length === 0 && <p className="job-state">Press the red button, read the passage, and press it again when you are done. You can take it as often as you like.</p>}
      <ul>
        {takes.map((take, n) => (
          <TakeRow key={take.id} take={take} name={nameOf(n)} comparison={retake.compare(take.id)!} inUse={take.id === committedTakeId}
            playing={playing === take.id} silent={silent} play={() => play(take)} trim={(from, to) => retake.trim(take.id, from, to)} commit={() => void retake.commit(take.id)} />
        ))}
      </ul>
    </section>
  );
}

/** "0.11s longer than", "0.9s shorter than" or "as long as", to the hundredth that is shown. */
function difference(delta: number): string {
  const shown = Math.round(Math.abs(delta) * 100) / 100;
  return shown === 0 ? "as long as" : `${seconds(shown)} ${delta > 0 ? "longer" : "shorter"} than`;
}

const SIDES = ["start", "end"] as const;

function TakeRow({ take, name, comparison, inUse, playing, silent, play, trim, commit }: {
  take: Take; name: string; comparison: Comparison; inUse: boolean; playing: boolean; silent: boolean;
  play(): void; trim(start: number, end: number): Outcome; commit(): void;
}) {
  /** What is typed, until the field is left: the workflow only gets trims that hold. */
  const [draft, setDraft] = useState<Partial<Record<keyof Span, string>>>({});
  const [refused, setRefused] = useState<string>();
  const edit = (side: keyof Span, text: string) => {
    const next = { ...draft, [side]: text };
    setDraft(next);
    // A side that is not being changed keeps its exact time, not the rounded one on screen.
    const time = (of: keyof Span) => (next[of] === undefined ? take.trim[of] : next[of].trim() ? Number(next[of]) : NaN);
    const outcome = trim(time("start"), time("end"));
    setRefused(outcome.ok ? undefined : outcome.message);
  };
  return (
    <li className={`card take${inUse ? " take-in-use" : ""}`} aria-label={name}>
      <div className="export-row">
        <Button variant="secondary" size="sm" className="icon-button" disabled={silent} onClick={play} aria-label={`${playing ? "Stop" : "Play"} ${name}`}>
          {playing ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
        </Button>
        <p className="take-compare">
          <strong>{name}</strong> {seconds(comparison.takeDurationSeconds)}, {difference(comparison.deltaSeconds)} the original
        </p>
        {inUse ? <StatusBadge tone="success" role="none" icon={<CheckIcon />}>In use</StatusBadge>
          : <Button size="sm" onClick={commit} aria-label={`Use ${name}`}>Use this take</Button>}
      </div>
      <div className="take-trim" role="group" aria-label={`Trim ${name}`}>
        {SIDES.map((side) => (
          <label key={side} className="tl-field">
            <span className="tl-muted">{side === "start" ? "Keep from" : "to"}</span>
            <input type="number" inputMode="decimal" min={0} max={take.durationSeconds} step={0.05} aria-invalid={!!refused}
              value={draft[side] ?? take.trim[side].toFixed(2)} onChange={(e) => edit(side, e.target.value)} onBlur={() => { if (!refused) setDraft({}); }} />
            <span aria-hidden="true">s</span>
          </label>
        ))}
        <span className="tl-muted">of {seconds(take.durationSeconds)}</span>
        {refused && <span className="take-refused" role="alert">{refused}</span>}
      </div>
    </li>
  );
}

/** What the recording is with the take in use, going back to the original, and the files. */
function Result({ api, track, retake, snapshot }: { api: ApiClient; track: Track; retake: Retake; snapshot: RetakeSnapshot }) {
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string>();
  const [files, setFiles] = useState<{ of: RetakeSnapshot; audio: { url: string; name: string }; captions: { url: string; name: string } }>();
  useEffect(() => () => { if (files) { URL.revokeObjectURL(files.audio.url); URL.revokeObjectURL(files.captions.url); } }, [files]);

  const inUse = snapshot.takes.findIndex((take) => take.id === snapshot.committedTakeId);
  const run = async () => {
    setExporting(true);
    setError(undefined);
    try {
      // Links to the audio expire, and a retake can take longer than that: get a fresh one.
      const { rawUrl } = await api.getTrack(track.trackId);
      const { audio, captions } = await retake.render(rawUrl!, `${track.filename.replace(/\.[^.]*$/, "")}${inUse < 0 ? "" : "-retake"}`);
      const link = (file: File) => ({ url: URL.createObjectURL(file), name: file.name });
      setFiles({ of: snapshot, audio: link(audio), captions: link(captions) });
    } catch (e) {
      setError(message(e));
    } finally {
      setExporting(false);
    }
  };

  return (
    <Card className="export-panel retake-result" role="region" aria-label="Result">
      <div className="export-row">
        <p className="job-state job-state-done" role="status">
          {inUse < 0 ? <span>The original passage is in use. The recording is {seconds(snapshot.outputDurationSeconds)} long.</span>
            : <><CheckIcon /> <span><strong>{nameOf(inUse)} is in use.</strong> The recording is {seconds(snapshot.outputDurationSeconds)} long, and was {seconds(snapshot.durationSeconds)}.</span></>}
        </p>
        {inUse >= 0 && <Button variant="ghost" size="sm" onClick={() => void retake.revert()}><RestoreIcon /> Revert to the original</Button>}
        <Button size="sm" loading={exporting} onClick={() => void run()}>{!exporting && <DownloadIcon />} Export WAV and captions</Button>
      </div>
      {/* Only files of what is on screen: after another change they would be the wrong ones. */}
      {files?.of === snapshot && (
        <div className="flex flex-wrap gap-2">
          <a className="btn btn-secondary btn-sm" href={files.audio.url} download={files.audio.name}><DownloadIcon /> Download audio</a>
          <a className="btn btn-secondary btn-sm" href={files.captions.url} download={files.captions.name}><DownloadIcon /> Download captions</a>
        </div>
      )}
      {error && <Alert variant="error" role="alert">The export failed. {error}</Alert>}
      <p className="job-state">
        Takes are only in the files you export here, which are made from the recording as you uploaded it{track.cuts.length + track.inserts.length > 0 && ", without the cuts and pauses you made in the transcript"}.
        Export and Publish on the recording's own page don't have them. To enhance the result, upload it as a new recording.
      </p>
    </Card>
  );
}

/** The recorder: one button starts a take and, pressed again, finishes it. */
function TakeRecorder({ recorder, name, add, starting }: { recorder: Recorder; name: string; add(file: File): Promise<unknown>; starting(): void }) {
  const wave = useRef<WaveformHandle>(null);
  const meter = useRef<HTMLDivElement>(null);
  useEffect(() => {
    recorder.onLevel((peak, position, kept) => {
      if (meter.current) meter.current.style.clipPath = `inset(0 ${((1 - position) * 100).toFixed(1)}% 0 0)`;
      wave.current?.push(peak, kept);
    });
  });
  const { state } = recorder;
  const live = state === "recording";
  const press = () => {
    wave.current?.clear();
    if (!live) { starting(); recorder.start(); return; }
    const file = recorder.stop();
    // The recorder lets go of its own copy once the take is in the list.
    void Promise.resolve(file && add(file)).finally(recorder.discard);
  };
  const status = live ? "Rec" : state === "ready" ? "Not recording" : state === "blocked" ? "No mic" : "…";
  return (
    <div className="console" role="region" aria-label="Recorder">
      <Waveform ref={wave} mode={live ? "recording" : "monitor"} />
      <div className="console-row">
        <div className="console-side">
          <span className="mic-chip mic-chip-locked"><MicIcon size={16} />
            <span className="mic-chip-name">{recorder.microphones.find((mic) => mic.deviceId === recorder.deviceId)?.label ?? "Microphone"}</span></span>
          <div className="led" role="img" aria-label="Microphone level"><div className="led-fill" ref={meter} /></div>
          {recorder.clipped && <span className="console-clip" role="status">Clipped: back off the gain</span>}
        </div>
        <div className="console-center">
          <div className="console-readout">
            <span className={`console-state${live ? " console-state-recording" : state === "ready" ? " console-state-ready" : ""}`}>{status}</span>
            <span className="console-time" role="timer" aria-label="Recorded time">{formatTime(recorder.seconds)}</span>
          </div>
          <button type="button" className={`rec-button${live ? " rec-button-live" : ""}`} onClick={press} disabled={!live && state !== "ready"}
            aria-label={live ? `Finish ${name}` : `Record ${name}`}>
            {live ? <StopIcon size={26} /> : state === "ready" || state === "blocked" ? <span className="rec-dot" /> : <Spinner />}
          </button>
          <div className="console-readout console-readout-end"><span className="console-hint">{name}</span></div>
        </div>
        <div className="console-side console-side-end" />
      </div>
    </div>
  );
}

/** How long the audio at `url` is, from its header. A fresh link to the same recording does not ask again. */
function useAudioLength(url: string | undefined): { seconds?: number; failed: boolean } {
  const [length, setLength] = useState<number>();
  const [failed, setFailed] = useState(false);
  const known = length !== undefined;
  useEffect(() => {
    if (!url || known) return;
    setFailed(false);
    const audio = new Audio();
    audio.preload = "metadata";
    audio.onloadedmetadata = () => setLength(audio.duration);
    audio.onerror = () => setFailed(true);
    audio.src = url;
    return () => { audio.onloadedmetadata = null; audio.onerror = null; audio.removeAttribute("src"); };
  }, [url, known]);
  return { seconds: length, failed };
}

/** Plays one stretch at a time: the passage as it was, or the kept part of a take. `expired` is called when a link stopped working. */
function useStretchPlayer(expired: () => void) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState<string>();
  const stretch = useRef<Span>({ start: 0, end: 0 });
  // Checked every frame: the element's own time updates come four times a second, which would let the next word through.
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const check = () => {
      if (audioRef.current && audioRef.current.currentTime >= stretch.current.end) audioRef.current.pause();
      frame = requestAnimationFrame(check);
    };
    frame = requestAnimationFrame(check);
    return () => cancelAnimationFrame(frame);
  }, [playing]);
  return {
    audioRef,
    /** What is playing: a take's id, or "original". */
    playing,
    events: {
      // Not sooner: Safari forgets a position set before it knows the file.
      onLoadedMetadata: () => { if (audioRef.current) audioRef.current.currentTime = stretch.current.start; },
      onPause: () => { if (audioRef.current?.paused) setPlaying(undefined); }, // not when it already plays the next stretch
      onError: () => { if (playing) { setPlaying(undefined); expired(); } },
    },
    toggle(key: string, url: string, span: Span) {
      const audio = audioRef.current;
      if (!audio) return;
      if (playing === key) { audio.pause(); return; }
      stretch.current = span;
      audio.src = url;
      setPlaying(key);
      void audio.play().catch(() => undefined); // onError has it
    },
    stop() { audioRef.current?.pause(); },
  };
}
