// Retake a passage of a recording (punch and roll): choose it in the transcript, record takes of it,
// trim and compare them, use one, and export the result as a WAV with captions. It is at
// #/tracks/<id>/retake; nothing links to it yet. What happens is in retakeSession.ts. This draws it and
// brings in the browser's part: the microphone, decoding and playback.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Card, Container, EmptyState, ErrorState, Spinner, StatusBadge, TextArea } from "@readysetcloud/ui";
import type { ApiClient, Track, Word } from "../api/types";
import { useTrack, useTranscript } from "../api/useTrack";
import { BackIcon, CheckIcon, DownloadIcon, MicIcon, RecordIcon, StopIcon, TextIcon, UndoIcon } from "../components/icons";
import { useRecorder } from "../recorder/useRecorder";
import { toPcm16 } from "../recorder/wav";
import { trackHref } from "../router";
import { RETAKE_RATE, wavOf } from "./retakeAudio";
import { RetakeSession } from "./retakeSession";
import { retakeStore } from "./retakeStore";
import type { RetakeResult, Take, TimeRange } from "./retakeWorkflow";

/** All of the audio is decoded into memory at once: for this much stereo, some 600 MB while it opens. */
const MAX_MINUTES = 15;

const seconds = (value: number) => `${value.toFixed(2)} s`;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Any audio the browser can play, as mono 16-bit PCM at RETAKE_RATE (it resamples while decoding). */
async function decode(bytes: ArrayBuffer): Promise<Int16Array> {
  const buffer = await new OfflineAudioContext(1, 1, RETAKE_RATE).decodeAudioData(bytes);
  const mono = new Float32Array(buffer.length);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const channel = buffer.getChannelData(c);
    for (let i = 0; i < mono.length; i++) mono[i]! += channel[i]! / buffer.numberOfChannels;
  }
  return toPcm16(mono);
}

async function openSession(track: Track, words: readonly Word[]): Promise<RetakeSession> {
  if (words[words.length - 1]!.end > MAX_MINUTES * 60) throw new Error(`Only recordings of up to ${MAX_MINUTES} minutes can be retaken here.`);
  const response = await fetch(track.rawUrl!);
  if (!response.ok) throw new Error(`The audio could not be downloaded (${response.status}).`);
  const original = await decode(await response.arrayBuffer()).catch(() => { throw new Error("This browser could not read the audio."); });
  return RetakeSession.open(track.trackId, original, words.map(({ text, start, end, speaker }) => ({ text, start, end, speaker })), retakeStore);
}

export function RetakePage({ api, trackId }: { api: ApiClient; trackId: string }) {
  const { track, loadError, reload } = useTrack(api, trackId);
  const { transcript, error: transcriptError, retry: retryTranscript } = useTranscript(api, track, reload);
  const words = transcript?.words;
  const [session, setSession] = useState<RetakeSession>();
  const [audioError, setAudioError] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  // Opened once: a fresh download link or a corrected word later on does not decode everything again.
  const ready = !!track?.rawUrl && !!words?.length;
  const source = useRef({ track, words });
  source.current = { track, words };
  useEffect(() => {
    if (!ready) return;
    let canceled = false;
    setAudioError(undefined);
    openSession(source.current.track!, source.current.words!)
      .then((opened) => { if (!canceled) setSession(opened); })
      .catch((error: unknown) => { if (!canceled) setAudioError(messageOf(error)); });
    return () => { canceled = true; };
  }, [ready, attempt]);

  return (
    <main>
      <Container className="page">
        <a className="back-link" href={trackHref(trackId)}><BackIcon /> Back to the recording</a>
        <h1 className="page-title track-title">Retake a passage</h1>
        {track && <p className="mt-1 text-sm text-muted-foreground">{track.post ? `${track.post.title} · ` : ""}{track.filename}</p>}
        {loadError && !track ? (
          <ErrorState heading="Couldn't load this recording" message={loadError} action={{ label: "Retry", onClick: () => void reload() }} />
        ) : transcriptError ? (
          <ErrorState heading="Couldn't load the transcript" message={transcriptError} action={{ label: "Retry", onClick: retryTranscript }} />
        ) : audioError ? (
          // The download link may have expired: get a fresh one first.
          <ErrorState heading="Couldn't open the audio" message={audioError} action={{ label: "Retry", onClick: () => void reload().then(() => setAttempt((n) => n + 1)) }} />
        ) : session && track && words ? (
          <Retake session={session} track={track} words={words} />
        ) : track && (!track.rawUrl || track.transcriptStatus !== "READY" || words?.length === 0) ? (
          <Card className="mt-4"><EmptyState icon={<TextIcon size={28} />} title="There is nothing to retake here yet"
            description="A passage is chosen in the transcript, so the recording needs its audio and a transcript first. Its own page shows where they are." /></Card>
        ) : (
          <p className="job-state mt-4" role="status"><Spinner /> Opening the recording…</p>
        )}
      </Container>
    </main>
  );
}

export function Retake({ session, track, words }: { session: RetakeSession; track: Track; words: readonly Word[] }) {
  const [snapshot, setSnapshot] = useState(() => session.snapshot());
  const [refusal, setRefusal] = useState<string>();
  /** Whether everything so far will survive a reload; undefined while it is being saved. */
  const [kept, setKept] = useState<boolean | undefined>(true);
  const [files, setFiles] = useState<{ wav: File; captions?: File }>();
  const [microphone, setMicrophone] = useState<"closed" | "open" | "blocked">(() => (snapshot.problem ? "blocked" : "closed"));
  /** What the next take says, once it is changed from what is there. */
  const [typed, setTyped] = useState<string>();
  const { selection, takes, committedTakeId, problem } = snapshot;

  /** Makes a change and shows what came of it. */
  const run = useCallback((change: () => RetakeResult) => {
    const result = change();
    setRefusal(result.ok ? undefined : result.message);
    setSnapshot(session.snapshot());
    setFiles(undefined); // of the recording as it was
    setKept(undefined);
    const saving = session.saved();
    void saving.then((saved) => { if (saving === session.saved()) setKept(saved); });
  }, [session]);
  const choose = useCallback((start: number, end: number) => { setTyped(undefined); run(() => session.select(start, end)); }, [run, session]);
  const denied = useCallback((message: string) => { setMicrophone("blocked"); run(() => session.permissionDenied(message)); }, [run, session]);

  const passage = useMemo(() => (selection ? wavOf(session.passageAudio(), "passage.wav") : undefined), [session, selection?.start, selection?.end]);
  const passageText = selection ? words.filter((word) => word.start < selection.end && word.end > selection.start).map((word) => word.text).join(" ") : "";
  const text = typed ?? takes.at(-1)?.words.map((word) => word.text).join(" ") ?? passageText;

  /** Whether the take is safely in the session, so that the recorder can let go of its own copy. */
  const add = async (file: File | undefined) => {
    try {
      const samples = file ? await decode(await file.arrayBuffer()) : new Int16Array(0);
      run(() => session.addTake(samples, text));
      return true;
    } catch {
      setRefusal("This take could not be read. The recordings page offers it for upload.");
      setMicrophone("closed");
      return false;
    }
  };
  const startOver = () => {
    if (!window.confirm("Throw all takes of this passage away? They can't be brought back.")) return;
    setTyped(undefined);
    run(() => session.startOver());
  };

  return (
    <>
      {session.unreadable && takes.length === 0 && <Alert variant="error" className="mt-3">Takes were saved for this recording, but they can't be used anymore.</Alert>}
      {kept === false && <Alert variant="error" className="mt-3">This browser is not saving your takes. They will be gone when you reload or close this page.</Alert>}

      <Card className="retake-card" role="region" aria-label="Passage">
        <h2 className="card-title">Passage</h2>
        <p className="job-state">{takes.length ? "Your takes are for this passage. Start over to retake another one." : "Click the first word of the passage, then its last."}</p>
        <Words words={words} selection={selection} locked={takes.length > 0} choose={choose} />
        {selection && (
          <>
            <div className="export-row">
              <Seconds label="From" value={selection.start} change={(start) => run(() => session.select(start, selection.end))} />
              <Seconds label="to" value={selection.end} change={(end) => run(() => session.select(selection.start, end))} />
              {takes.length > 0 && <Button variant="ghost" size="sm" onClick={startOver}>Start over</Button>}
            </div>
            <Clip file={passage} label="The passage as recorded" />
          </>
        )}
      </Card>

      {selection && (
        <Card className="retake-card" role="region" aria-label="Record">
          <h2 className="card-title">Record</h2>
          <TextArea label="What you'll say" rows={2} value={text} onChange={(e) => setTyped(e.target.value)}
            hint="Becomes the take's captions, timed by estimate: takes are not transcribed." />
          {microphone === "open" ? <TakeRecorder number={takes.length + 1} add={add} denied={denied} close={() => setMicrophone("closed")} /> : (
            <>
              {microphone === "blocked" && problem && <Alert variant="error">{problem.message}</Alert>}
              <div className="export-row"><Button onClick={() => setMicrophone("open")}><MicIcon /> {microphone === "blocked" ? "Try again" : "Open the microphone"}</Button></div>
            </>
          )}
        </Card>
      )}
      {refusal && <Alert variant="error" className="mt-3">{refusal}</Alert>}

      {takes.map((take, n) => <TakeCard key={take.id} session={session} take={take} number={n + 1} committed={take.id === committedTakeId} run={run} />)}

      {selection && (
        <Card className="retake-card" role="region" aria-label="Result">
          <h2 className="card-title">Result</h2>
          <p className="job-state" role="status">
            {committedTakeId === null ? `The recording is as it was, ${seconds(snapshot.durationSeconds)}. Use a take to change it.`
              : `Take ${takes.findIndex((take) => take.id === committedTakeId) + 1} is in place of the passage: ${seconds(snapshot.durationSeconds)} became ${seconds(snapshot.outputDurationSeconds)}.`}
            {track.cuts.length + track.inserts.length > 0 && " The edits on the recording's own page are not in it."}
          </p>
          <div className="export-row">
            <Button onClick={() => setFiles(session.exportFiles(`${track.filename.replace(/\.[^.]*$/, "")}-retake`))}><DownloadIcon /> Export</Button>
            {committedTakeId !== null && <Button variant="secondary" onClick={() => run(() => session.revert())}><UndoIcon /> Revert to the original</Button>}
            {kept !== false && <span className="edit-status">{kept ? <><CheckIcon /> Saved in this browser</> : <><Spinner /> Saving…</>}</span>}
          </div>
          {files && (
            <>
              <Clip file={files.wav} label="The exported recording" />
              <div className="export-row">
                <Download file={files.wav}>Download WAV</Download>
                {files.captions && <Download file={files.captions}>Download captions</Download>}
              </div>
            </>
          )}
        </Card>
      )}
    </>
  );
}

/** The transcript, to choose the passage in: the first click takes one word, the next one stretches it to there. */
const Words = memo(function Words({ words, selection, locked, choose }: {
  words: readonly Word[]; selection: TimeRange | null; locked: boolean; choose(start: number, end: number): void;
}) {
  const [first, setFirst] = useState<number>();
  const pick = (i: number) => {
    const from = first ?? i;
    setFirst(first === undefined ? i : undefined);
    choose(words[Math.min(from, i)]!.start, words[Math.max(from, i)]!.end);
  };
  return (
    <div className="retake-words" role="group" aria-label="Transcript">
      {words.map((word, i) => (
        <button key={i} type="button" className="w" disabled={locked} onClick={() => pick(i)}
          aria-pressed={!!selection && word.start < selection.end && word.end > selection.start}>{word.text}</button>
      ))}
    </div>
  );
});

/** The microphone, which is open only while this is shown. Shows why when there is none to open; one that is denied is the page's to show. */
function TakeRecorder({ number, add, denied, close }: {
  number: number; add(file: File | undefined): Promise<boolean>; denied(message: string): void; close(): void;
}) {
  const recorder = useRecorder();
  const { state, problem } = recorder;
  const meter = useRef<HTMLMeterElement>(null);
  useEffect(() => { recorder.onLevel((_peak, position) => { if (meter.current) meter.current.value = position; }); });
  useEffect(() => { if (recorder.denied && problem) denied(problem); }, [recorder.denied, problem, denied]);
  const finish = async () => { if (await add(recorder.stop())) recorder.discard(); };

  if (state === "blocked") {
    return (
      <>
        <Alert variant="error">{problem}</Alert>
        <div className="export-row"><Button onClick={recorder.retry}><MicIcon /> Try again</Button></div>
      </>
    );
  }
  const recording = state === "recording";
  return (
    <div className="export-row" role="group" aria-label="Recorder">
      {recording ? <Button variant="error" onClick={() => void finish()}><StopIcon size={16} /> Finish take {number}</Button>
        : <Button onClick={recorder.start} loading={state !== "ready"}>{state === "ready" && <RecordIcon size={16} />} Record take {number}</Button>}
      <span className="time" role="timer">{recorder.seconds.toFixed(1)} s</span>
      <meter ref={meter} min={0} max={1} aria-label="Microphone level" />
      {recorder.microphones.length > 1 && (
        <select className="input retake-mic" aria-label="Microphone" value={recorder.deviceId} disabled={state !== "ready"} onChange={(e) => recorder.choose(e.target.value)}>
          {recorder.microphones.map((mic) => <option key={mic.deviceId} value={mic.deviceId}>{mic.label}</option>)}
        </select>
      )}
      <Button variant="ghost" size="sm" onClick={recording ? recorder.discard : close}>{recording ? "Discard" : "Close the microphone"}</Button>
      {recorder.clipped && <span className="text-sm text-error-600" role="status">Clipped: back off the gain</span>}
    </div>
  );
}

function TakeCard({ session, take, number, committed, run }: {
  session: RetakeSession; take: Take; number: number; committed: boolean; run(change: () => RetakeResult): void;
}) {
  const { start, end } = take.trim;
  const clip = useMemo(() => wavOf(session.takeAudio(take.id), "take.wav"), [session, take.id, start, end]);
  const { originalDurationSeconds, takeDurationSeconds, deltaSeconds } = session.compare(take.id)!;
  return (
    <Card className="retake-card" role="region" aria-label={`Take ${number}`}>
      <div className="export-row">
        <h2 className="card-title">Take {number}</h2>
        {committed && <StatusBadge tone="success" icon={<CheckIcon />}>In the recording</StatusBadge>}
      </div>
      <Clip file={clip} label={`Take ${number}, trimmed`} />
      <div className="export-row">
        <Seconds label="Keep from" value={start} change={(value) => run(() => session.trimTake(take.id, value, end))} />
        <Seconds label="to" value={end} change={(value) => run(() => session.trimTake(take.id, start, value))} />
        <span className="tl-muted">of {seconds(take.durationSeconds)}</span>
      </div>
      <div className="export-row">
        <p className="job-state">
          The passage is {seconds(originalDurationSeconds)}, this take {seconds(takeDurationSeconds)}
          {Math.abs(deltaSeconds) < 0.005 ? ", the same." : `: ${seconds(Math.abs(deltaSeconds))} ${deltaSeconds > 0 ? "longer" : "shorter"}.`}
        </p>
        {!committed && <Button variant="secondary" onClick={() => run(() => session.commit(take.id))}>Use this take</Button>}
      </div>
    </Card>
  );
}

/** A time, applied on Enter or when the field is left. It shows what is in effect again when that is refused. */
function Seconds({ label, value, change }: { label: string; value: number; change(value: number): void }) {
  const [draft, setDraft] = useState<string>();
  const apply = () => {
    if (draft?.trim() && Number.isFinite(Number(draft))) change(Number(draft));
    setDraft(undefined);
  };
  return (
    <label className="tl-field">
      {label}
      <input type="number" min={0} step={0.1} value={draft ?? Math.round(value * 1000) / 1000} onChange={(e) => setDraft(e.target.value)}
        onBlur={apply} onKeyDown={(e) => { if (e.key === "Enter") apply(); }} />
      s
    </label>
  );
}

/** An address for a file made here, for as long as it is shown. */
function useObjectUrl(file: File | undefined): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!file) return;
    const made = URL.createObjectURL(file);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [file]);
  return url;
}

const Clip = ({ file, label }: { file: File | undefined; label: string }) => <audio controls src={useObjectUrl(file)} aria-label={label} />;
const Download = ({ file, children }: { file: File; children: React.ReactNode }) => (
  <a className="btn btn-secondary btn-sm" href={useObjectUrl(file)} download={file.name}><DownloadIcon /> {children}</a>
);
