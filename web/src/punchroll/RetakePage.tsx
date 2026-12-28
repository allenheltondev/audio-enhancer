// Re-record a passage of a recording ("punch and roll"), at #/retake/<trackId>: choose the words to
// replace, record takes of them, trim and compare the takes, put one in the recording, export, revert.
//
// RetakeWorkflow decides what each step does. This adds the microphone, the audio and IndexedDB, so a
// reload comes back to the same takes. It all happens in this browser: the track and its edits are
// not touched, and the files are made here, not by the export worker.
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Container, ErrorState, Skeleton, StatusBadge, TextArea } from "@readysetcloud/ui";
import type { ApiClient, Word } from "../api/types";
import { BackIcon, CheckIcon, DownloadIcon, MicIcon, PauseIcon, PlayIcon, StopIcon, UndoIcon } from "../components/icons";
import { useRecorder } from "../recorder/useRecorder";
import { trackHref } from "../router";
import { preciseTime } from "../timeline/geometry";
import { seconds } from "../transcript/TranscriptView";
import { estimateWords, openSound, readWav, retakeFiles, secondsOf, type Decode } from "./retakeFiles";
import { clearRetake, loadRetake, saveRetake } from "./retakeStore";
import { RetakeWorkflow, type Comparison, type Range, type RetakeResult, type Take } from "./retakeWorkflow";

/** Longer recordings are refused: they are decoded whole, and 20 minutes of stereo already take about 400 MB. */
const MAX_SECONDS = 20 * 60;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const decode: Decode = async (file, sampleRate) => {
  // Decoding takes the buffer away from its owner, so it gets a copy.
  const buffer = await new OfflineAudioContext(1, 1, sampleRate).decodeAudioData(file.slice(0));
  return { sampleRate, channels: Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c)) };
};

interface Retake {
  /** The recording's file name without its extension. */
  name: string;
  /** Whether it has cuts or added pauses, which do not count here. */
  edited: boolean;
  words: readonly Word[];
  original: Blob;
  workflow: RetakeWorkflow;
  /** Each take's WAV, by the take's id. */
  takes: Map<string, ArrayBuffer>;
}

/** The recording, with the retake of it that was in progress in this browser, if any. */
async function openRetake(api: ApiClient, trackId: string): Promise<Retake> {
  const track = await api.getTrack(trackId);
  if (!track.rawUrl) throw new Error("Its upload has not finished.");
  if (track.transcriptStatus !== "READY") throw new Error("It has no transcript yet, and a passage is chosen by its words.");
  const { words } = await api.getTranscript(track);
  if (!words.length) throw new Error("No speech was found in it, and a passage is chosen by its words.");
  if (words.at(-1)!.end > MAX_SECONDS) throw new Error(`It is longer than ${MAX_SECONDS / 60} minutes, too long to put together in the browser.`);
  const response = await fetch(track.rawUrl);
  if (!response.ok) throw new Error(`Its audio could not be downloaded (HTTP ${response.status}).`);
  const original = await response.blob();
  const recording = { name: track.filename.replace(/\.[^.]*$/, ""), edited: track.cuts.length + track.inserts.length > 0, words, original };
  const saved = await loadRetake(trackId).catch(() => undefined); // no storage here: the page says so when it cannot save
  if (saved) {
    try {
      return { ...recording, workflow: RetakeWorkflow.restore(saved.workflow, words), takes: saved.takes };
    } catch {
      await clearRetake(trackId); // damaged, or from another version of the app
    }
  }
  const sound = await openSound(await original.arrayBuffer(), decode);
  return { ...recording, workflow: new RetakeWorkflow(secondsOf(sound), words), takes: new Map() };
}

export function RetakePage({ api, trackId }: { api: ApiClient; trackId: string }) {
  const [retake, setRetake] = useState<Retake>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let canceled = false;
    openRetake(api, trackId).then((opened) => { if (!canceled) setRetake(opened); }, (e: unknown) => { if (!canceled) setError(messageOf(e)); });
    return () => { canceled = true; };
  }, [api, trackId, attempt]);
  const open = () => { setRetake(undefined); setError(undefined); setAttempt((n) => n + 1); };

  return (
    <main>
      <Container className="page">
        <a className="back-link" href={trackHref(trackId)}><BackIcon /> Back to the recording</a>
        <h1 className="page-title">Re-record a passage</h1>
        {error ? <ErrorState heading="Couldn't open this recording" message={error} action={{ label: "Retry", onClick: open }} />
          : !retake ? <Skeleton className="mt-6" width="100%" height="8rem" />
          : <RetakeSteps trackId={trackId} {...retake} startOver={() => void clearRetake(trackId).catch(() => {}).then(open)} />}
      </Container>
    </main>
  );
}

function RetakeSteps({ trackId, name, edited, words, original, workflow, takes, startOver }: Retake & { trackId: string; startOver(): void }) {
  const [view, setView] = useState(() => workflow.snapshot());
  const [refusal, setRefusal] = useState<string>();
  const [unsaved, setUnsaved] = useState(false);
  const [files, setFiles] = useState<{ audio: string; captions: string }>();
  const { durationSeconds, selection, committedTakeId } = view;
  const passage = useMemo(() => words.filter((word) => isInside(word, selection)), [words, selection]);
  /** What the next take will say, for its captions: the passage's own words, unless it is read differently. */
  const [script, setScript] = useState(() => textOf(passage));
  const clip = useClip();

  /** Makes a change and saves it, or says why it was refused. Returns whether it was made. */
  const change = useCallback((run: () => RetakeResult): boolean => {
    const result = run();
    setRefusal(result.ok ? undefined : result.message);
    if (!result.ok) return false;
    setView(workflow.snapshot());
    setFiles(undefined); // they hold the recording as it was
    saveRetake(trackId, { workflow: workflow.serialize(), takes }).then(() => setUnsaved(false), () => setUnsaved(true));
    return true;
  }, [workflow, takes, trackId]);

  const choose = useCallback((first: number, last: number) => {
    // A transcript's last word can end a moment after the audio does.
    const chosen = change(() => workflow.select(words[first]!.start, Math.min(words[last]!.end, durationSeconds)));
    if (chosen) setScript(textOf(words.slice(first, last + 1)));
  }, [change, workflow, words, durationSeconds]);

  const [microphone, setMicrophone] = useState(false);
  const noMicrophone = useCallback((message: string, denied: boolean) => {
    setMicrophone(false);
    if (denied) change(() => workflow.permissionDenied(message));
    else setRefusal(message);
  }, [change, workflow]);

  const addTake = async (file: File | undefined) => {
    const wav = await file?.arrayBuffer();
    const sound = wav && readWav(wav);
    const id = `take-${view.takes.length + 1}`;
    if (wav) takes.set(id, wav);
    change(() => workflow.addTake({ id, durationSeconds: sound ? secondsOf(sound) : 0, words: sound && estimateWords(script, sound, passage[0]?.speaker) }));
  };

  const [exporting, setExporting] = useState(false);
  useEffect(() => () => { if (files) { URL.revokeObjectURL(files.audio); URL.revokeObjectURL(files.captions); } }, [files]);
  const exportFiles = async () => {
    setExporting(true);
    setRefusal(undefined);
    try {
      const { audio, captions } = await retakeFiles(workflow, await original.arrayBuffer(), takes, decode);
      setFiles({ audio: URL.createObjectURL(audio), captions: URL.createObjectURL(captions) });
    } catch (e) {
      setRefusal(messageOf(e));
    } finally {
      setExporting(false);
    }
  };

  /** Which take is in the recording, counting from 1; 0 for none. */
  const used = view.takes.findIndex((take) => take.id === committedTakeId) + 1;
  const listen = (key: string, label: string, file: () => Blob, range: Range) => (
    <Button variant="ghost" size="sm" aria-label={`${clip.playing === key ? "Stop" : "Play"} ${label}`} onClick={() => clip.toggle(key, file, range)}>
      {clip.playing === key ? <PauseIcon size={16} /> : <PlayIcon size={16} />} {clip.playing === key ? "Stop" : "Play"}
    </Button>
  );

  return (
    // While the files are being made, nothing may change under them.
    <fieldset className="mt-5 grid min-w-0 gap-7" disabled={exporting}>
      {clip.audio}
      <section className="grid gap-2" aria-label="Passage">
        <h2 className="card-title">Passage</h2>
        <p className="text-sm text-muted-foreground">
          {name}. {used ? "Revert to choose another passage." : "Choose the first word to replace, then the last."}
        </p>
        <Transcript words={words} selection={selection} locked={!!used} choose={choose} />
      </section>

      {selection && (
        <section className="grid gap-3" aria-label="Takes">
          <h2 className="card-title">Takes</h2>
          <div className="export-row text-sm text-muted-foreground">
            <span className="mr-auto">The original passage is {seconds(selection.end - selection.start)} long.</span>
            {listen("original", "the original passage", () => original, selection)}
          </div>
          <TextArea label="What you will say" rows={2} value={script} onChange={(e) => setScript(e.target.value)}
            hint="For the captions. Their times within a take are an estimate." />
          {microphone ? <TakeRecorder number={view.takes.length + 1} onStart={clip.stop} onTake={(file) => void addTake(file)} onFail={noMicrophone} /> : (
            <div className="grid justify-items-start gap-3">
              {view.problem && <Alert variant="error">{view.problem.message}</Alert>}
              <Button onClick={() => { setRefusal(undefined); setMicrophone(true); }}><MicIcon /> {view.problem ? "Try again" : "Turn on the microphone"}</Button>
            </div>
          )}
          <ul className="grid gap-3">
            {view.takes.map((take, i) => (
              <TakeCard key={take.id} name={`Take ${i + 1}`} take={take} used={take.id === committedTakeId} comparison={workflow.compare(take.id)!}
                listen={listen(take.id, `take ${i + 1}`, () => new Blob([takes.get(take.id)!], { type: "audio/wav" }), take.trim)}
                trim={(start, end) => change(() => workflow.trimTake(take.id, start, end))}
                use={() => change(() => workflow.commit(take.id))} />
            ))}
          </ul>
        </section>
      )}
      {refusal && <Alert variant="error">{refusal}</Alert>}
      {unsaved && <Alert variant="error">This browser could not save your takes: they will be gone when you leave this page.</Alert>}

      <section className="grid gap-3" aria-label="Result">
        <h2 className="card-title">Result</h2>
        <p className="text-sm text-muted-foreground" role="status">
          {used ? <>Take {used} is in the recording, now {preciseTime(view.outputDurationSeconds)} long. The original is {preciseTime(durationSeconds)}.</>
            : <>The recording is the original, {preciseTime(durationSeconds)} long.</>}
          {edited && " Its cuts and added pauses are not applied here."}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button loading={exporting} onClick={() => void exportFiles()}>{!exporting && <DownloadIcon />} Export WAV and captions</Button>
          {!!used && <Button variant="secondary" onClick={() => change(() => workflow.revert())}><UndoIcon /> Revert to the original</Button>}
          {selection && (
            <Button variant="ghost" onClick={() => { if (!view.takes.length || window.confirm("Discard the takes? They can't be brought back.")) startOver(); }}>Start over</Button>
          )}
        </div>
        {files && (
          <div className="flex flex-wrap items-center gap-2">
            <audio controls src={files.audio} aria-label="The exported recording" />
            <a className="btn btn-secondary btn-sm" href={files.audio} download={`${name}-retake.wav`}><DownloadIcon /> Download audio</a>
            <a className="btn btn-secondary btn-sm" href={files.captions} download={`${name}-retake.srt`}><DownloadIcon /> Download captions</a>
          </div>
        )}
      </section>
    </fieldset>
  );
}

const isInside = (word: Word, range: Range | null) => !!range && word.start < range.end && word.end > range.start;
const textOf = (words: readonly Word[]) => words.map((word) => word.text).join(" ");

/** The words of the recording, to choose the passage by its first and last. Memoized: the recorder's clock re-renders the page. */
const Transcript = memo(function Transcript({ words, selection, locked, choose }: {
  words: readonly Word[]; selection: Range | null; locked: boolean; choose(first: number, last: number): void;
}) {
  /** The first word, while the last one is awaited. */
  const [first, setFirst] = useState<number>();
  const press = (i: number) => {
    choose(Math.min(first ?? i, i), Math.max(first ?? i, i));
    setFirst(first === undefined ? i : undefined);
  };
  return (
    <p className="retake-words" role="group" aria-label="Transcript">
      {words.map((word, i) => (
        <Fragment key={i}>
          <button type="button" className="retake-word" disabled={locked} aria-pressed={isInside(word, selection)} onClick={() => press(i)}>{word.text}</button>{" "}
        </Fragment>
      ))}
    </p>
  );
});

/** The microphone, once it was asked for: its level, and recording takes. It is let go when this goes away. */
function TakeRecorder({ number, onStart, onTake, onFail }: {
  number: number; onStart(): void; onTake(file: File | undefined): void; onFail(message: string, denied: boolean): void;
}) {
  const recorder = useRecorder();
  const { state, problem, denied } = recorder;
  const level = useRef<HTMLMeterElement>(null);
  useEffect(() => { recorder.onLevel((_peak, position) => { if (level.current) level.current.value = position; }); });
  useEffect(() => { if (state === "blocked") onFail(problem!, denied); }, [state, problem, denied, onFail]);
  const start = () => {
    onStart(); // or the take would have what is playing in it
    recorder.start();
  };
  const stop = () => {
    const file = recorder.stop();
    recorder.discard(); // the take is kept with the retake, not as a recording of its own
    onTake(file);
  };
  return (
    <div className="export-row">
      {state === "recording" ? <Button variant="error" onClick={stop}><StopIcon size={16} /> Stop</Button>
        : <Button loading={state !== "ready"} onClick={start}>{state === "ready" && <MicIcon />} Record take {number}</Button>}
      <span className="font-mono text-sm tabular-nums" role="timer" aria-label="Recorded time">{recorder.seconds.toFixed(1)}s</span>
      <meter ref={level} className="w-32" min={0} max={1} aria-label="Microphone level" />
      {recorder.clipped && <span className="text-sm text-error-600" role="status">Clipped: back off the gain</span>}
    </div>
  );
}

function TakeCard({ name, take, used, comparison, listen, trim, use }: {
  name: string; take: Take; used: boolean; comparison: Comparison; listen: React.ReactNode; trim(start: number, end: number): void; use(): void;
}) {
  const { start, end } = take.trim;
  const edge = (label: string, value: number, move: (to: number) => void) => (
    <label className="retake-edge">
      <span>{label}</span>
      <input type="range" min={0} max={take.durationSeconds} step={0.01} value={value} aria-valuetext={seconds(value)} onChange={(e) => move(Number(e.target.value))} />
      <span className="font-mono tabular-nums" aria-hidden="true">{seconds(value)}</span>
    </label>
  );
  const { takeDurationSeconds, deltaSeconds } = comparison;
  const difference = Math.abs(deltaSeconds) < 0.005 ? "as long as the original" : `${seconds(Math.abs(deltaSeconds))} ${deltaSeconds > 0 ? "longer" : "shorter"} than the original`;
  return (
    <li className="card grid gap-1 px-4 py-3" aria-label={name}>
      <div className="export-row">
        <h3 className="card-title mr-auto">{name}</h3>
        {listen}
        {used ? <StatusBadge tone="success" icon={<CheckIcon />}>In the recording</StatusBadge> : <Button size="sm" onClick={use}>Use this take</Button>}
      </div>
      {edge("Start", start, (to) => trim(to, end))}
      {edge("End", end, (to) => trim(start, to))}
      <p className="text-sm text-muted-foreground">Keeps {seconds(takeDurationSeconds)} of {seconds(take.durationSeconds)}: {difference}.</p>
    </li>
  );
}

/** Plays a stretch of a file, one at a time. */
function useClip() {
  const element = useRef<HTMLAudioElement>(null);
  const clip = useRef<{ key: string; url: string; end: number }>(undefined);
  const [playing, setPlaying] = useState<string>();
  const unload = () => { if (clip.current) URL.revokeObjectURL(clip.current.url); };
  useEffect(() => unload, []);
  // Stops at the end by watching every frame: left to "#t=start,end", browsers run a quarter of a second over.
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const watch = () => {
      if (element.current!.currentTime >= clip.current!.end) element.current!.pause();
      frame = requestAnimationFrame(watch);
    };
    frame = requestAnimationFrame(watch);
    return () => cancelAnimationFrame(frame);
  }, [playing]);
  const stop = () => element.current?.pause();
  const toggle = (key: string, file: () => Blob, { start, end }: Range) => {
    if (playing === key) { stop(); return; }
    const audio = element.current!;
    unload();
    clip.current = { key, url: URL.createObjectURL(file()), end };
    audio.src = `${clip.current.url}#t=${start},${end}`;
    void audio.play().catch(() => {}); // interrupted by the next one
  };
  const stopped = () => setPlaying(undefined);
  return { playing, toggle, stop, audio: <audio ref={element} onPlay={() => setPlaying(clip.current?.key)} onPause={stopped} onEnded={stopped} onError={stopped} /> };
}
