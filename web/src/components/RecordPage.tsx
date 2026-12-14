// Record a narration in the app. The page is the stage: the post to read (or nothing, to just talk).
// The recorder is a console docked to the bottom of the window: a live waveform, one record button,
// the time, the level, and the microphone as a chip. After a take the same console plays it back and
// uploads it. Started from a blog post, the recording is created already linked to it.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Container, Skeleton, Spinner } from "@readysetcloud/ui";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ApiClient, PostScript } from "../api/types";
import { useRecorder } from "../recorder/useRecorder";
import { Waveform, type WaveformHandle } from "../recorder/Waveform";
import { trackHref } from "../router";
import { formatTime } from "../transcript/timeline";
import { BackIcon, CheckIcon, CloseIcon, DownloadIcon, MicIcon, PauseIcon, PlayIcon, UploadIcon } from "./icons";

export function RecordPage({ api, contentId }: { api: ApiClient; contentId?: string }) {
  const [post, setPost] = useState<PostScript>();
  const [postError, setPostError] = useState<string>();
  useEffect(() => {
    if (!contentId) return;
    let canceled = false;
    api.getPostScript(contentId).then((p) => { if (!canceled) setPost(p); })
      .catch((e: unknown) => { if (!canceled) setPostError(e instanceof Error ? e.message : String(e)); });
    return () => { canceled = true; };
  }, [api, contentId]);

  const recorder = useRecorder(post ? { contentId: post.contentId, title: post.title } : undefined);
  const { state } = recorder;
  const wave = useRef<WaveformHandle>(null);
  const meter = useRef<HTMLDivElement>(null);
  useEffect(() => {
    recorder.onLevel((peak, position, kept) => {
      if (meter.current) meter.current.style.clipPath = `inset(0 ${((1 - position) * 100).toFixed(1)}% 0 0)`;
      wave.current?.push(peak, kept);
    });
  });

  const [take, setTake] = useState<{ file: File; url: string }>();
  const [progress, setProgress] = useState<number>();
  const [uploadError, setUploadError] = useState<string>();
  useEffect(() => () => { if (take) URL.revokeObjectURL(take.url); }, [take]);

  // Playback of the finished take, in the console.
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [played, setPlayed] = useState(0);
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => { setPlayed(audio.current?.currentTime ?? 0); frame = requestAnimationFrame(tick); };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);
  const togglePlay = () => { const el = audio.current; if (el) void (el.paused ? el.play() : el.pause()); };

  const start = () => { wave.current?.clear(); recorder.start(); };
  const finish = () => {
    const file = recorder.stop();
    if (file) setTake({ file, url: URL.createObjectURL(file) });
    else recorder.discard();
  };
  // Back to a clean slate: nothing is recording until the red button is pressed again. A take long
  // enough to be real work asks first; an accidental one just goes.
  const again = () => {
    if (recorder.seconds >= 10 && !window.confirm("Discard this take? It can't be brought back.")) return;
    setTake(undefined); setUploadError(undefined); setPlaying(false); setPlayed(0); wave.current?.clear(); recorder.discard();
  };
  const upload = () => {
    if (!take) return;
    audio.current?.pause();
    setUploadError(undefined);
    setProgress(0);
    api.uploadTrack(take.file, setProgress, contentId && post ? contentId : undefined)
      .then((track) => { recorder.uploaded(); location.hash = trackHref(track.trackId); })
      .catch((e: unknown) => { setProgress(undefined); setUploadError(e instanceof Error ? e.message : String(e)); });
  };

  const live = state === "recording" || state === "paused";
  const waitingForPost = !!contentId && !post && !postError;
  const canRecord = state === "ready" && !take && !waitingForPost;
  const primary = () => {
    if (take) togglePlay();
    else if (canRecord) start();
    else if (state === "recording") recorder.pause();
    else if (state === "paused") recorder.resume();
  };

  // Space is the record button (or play, once there is a take), unless focus is on a control that uses the key.
  const act = useRef(primary);
  act.current = primary;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== " " || e.repeat || (e.target as HTMLElement).closest("input, textarea, select, button, a")) return;
      e.preventDefault();
      act.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const micLabel = recorder.microphones.find((mic) => mic.deviceId === recorder.deviceId)?.label
    ?? (state === "starting" ? "Opening the microphone…" : state === "blocked" ? "No microphone" : "Default microphone");
  const status = take ? "Take" : state === "recording" ? "Rec" : state === "paused" ? "Paused" : state === "ready" ? "Not recording" : state === "blocked" ? "No mic" : "…";
  const uploading = progress !== undefined;

  return (
    <>
      <main>
        <Container className="page record-page">
          <a className="back-link" href="#/"><BackIcon /> All recordings</a>
          <p className="record-kicker">{contentId ? "Narrating" : "New recording"}</p>
          <h1 className="page-title">{contentId ? (post?.title ?? (postError ? "Untitled post" : <Skeleton width="60%" height="2.25rem" />)) : "Just talk"}</h1>
          {postError && <Alert variant="error" className="mt-3">{postError} You can still record, and link the post afterward.</Alert>}
          {state === "blocked" && (
            <div className="record-blocked">
              <Alert variant="error">{recorder.problem}</Alert>
              <Button onClick={recorder.retry}><MicIcon /> Try again</Button>
            </div>
          )}

          {contentId && !postError
            ? (post ? <Script post={post} /> : <div className="script"><Skeleton width="100%" height="8rem" /></div>)
            : (
              <p className="record-empty">
                No script here. Press the red button, say what you came to say, and press it again to pause.
                If you flub a line, read it again and keep going: earlier takes show up as suggested cuts after upload.
              </p>
            )}
        </Container>
      </main>

      <div className={take ? "console console-review" : "console"} role="region" aria-label="Recorder">
        <Waveform ref={wave} mode={take ? "review" : state === "recording" ? "recording" : state === "paused" ? "paused" : "monitor"}
          progress={take && recorder.seconds ? Math.min(1, played / recorder.seconds) : 0}
          onSeek={(fraction) => { if (audio.current) { audio.current.currentTime = fraction * recorder.seconds; setPlayed(audio.current.currentTime); } }} />
        {take && <audio ref={audio} src={take.url} preload="auto" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
          onEnded={() => { setPlaying(false); setPlayed(0); }} />}

        <div className="console-row">
          <div className="console-side">
            {take ? (
              <span className="console-file" title={take.file.name}>{take.file.name}</span>
            ) : (
              <>
                <label className={`mic-chip${live || state !== "ready" ? " mic-chip-locked" : ""}`} title={live ? "Finish the take to change microphone" : "Choose the microphone"}>
                  <MicIcon size={16} />
                  <span className="mic-chip-name">{micLabel}</span>
                  {!live && state === "ready" && recorder.microphones.length > 1 && <span className="mic-chip-caret" aria-hidden>▾</span>}
                  <select aria-label="Microphone" value={recorder.deviceId} disabled={live || state !== "ready"} onChange={(e) => recorder.choose(e.target.value)}>
                    {recorder.microphones.length === 0 && <option value="">{micLabel}</option>}
                    {recorder.microphones.map((mic) => <option key={mic.deviceId} value={mic.deviceId}>{mic.label}</option>)}
                  </select>
                </label>
                <div className="led" role="img" aria-label="Microphone level"><div className="led-fill" ref={meter} /></div>
                {recorder.clipped && <span className="console-clip" role="status">Clipped: back off the gain</span>}
              </>
            )}
          </div>

          <div className="console-center">
            <div className="console-readout">
              <span className={`console-state ${STATE_CLASS[take ? "take" : state] ?? ""}`}>{status}</span>
              <span className="console-time" role="timer" aria-label={take ? "Playback position" : "Recorded time"}>
                {take ? formatTime(played) : formatTime(recorder.seconds)}
              </span>
            </div>
            {take ? (
              <button type="button" className="rec-button rec-button-play" onClick={togglePlay} disabled={uploading} aria-label={playing ? "Pause playback" : "Play the take"}>
                {playing ? <PauseIcon size={26} /> : <PlayIcon size={26} />}
              </button>
            ) : (
              <button type="button" className={`rec-button${state === "recording" ? " rec-button-live" : ""}`} onClick={primary}
                disabled={!canRecord && !live}
                aria-label={state === "recording" ? "Pause recording" : state === "paused" ? "Resume recording" : "Start recording"}>
                {state === "starting" || waitingForPost ? <Spinner /> : state === "recording" ? <PauseIcon size={26} /> : <span className="rec-dot" />}
              </button>
            )}
            <div className="console-readout console-readout-end">
              {take ? <span className="console-total">of {formatTime(recorder.seconds)}</span>
                : live ? <button type="button" className="console-finish" onClick={finish}><CheckIcon size={16} /> Finish</button>
                : <span className="console-hint"><kbd>Space</kbd> to record</span>}
            </div>
          </div>

          <div className="console-side console-side-end">
            {take ? (
              uploading ? (
                <div className="console-upload" role="status">
                  <span>Uploading {Math.round(progress * 100)}%</span>
                  <div className="console-progress"><div style={{ transform: `scaleX(${progress})` }} /></div>
                </div>
              ) : (
                <>
                  {uploadError && <span className="console-clip" role="alert" title={uploadError}>Upload failed</span>}
                  <a className="console-link" href={take.url} download={take.file.name} title="Save a copy of the take to this computer"><DownloadIcon size={16} /><span>Save</span></a>
                  <button type="button" className="console-link" onClick={again} title="Throw this take away and start from a clean slate"><CloseIcon size={16} /><span>Discard</span></button>
                  <button type="button" className="console-go" onClick={upload}><UploadIcon size={18} /> {uploadError ? "Try again" : "Upload and enhance"}</button>
                </>
              )
            ) : live ? (
              <>
                <span className="console-hint"><kbd>Space</kbd> {state === "recording" ? "to pause" : "to resume"}</span>
                <button type="button" className="console-link" onClick={again} title="Stop and throw this take away"><CloseIcon size={16} /><span>Discard</span></button>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </>
  );
}

/** Written out in full: the stylesheet only keeps class names it can find in the source. */
const STATE_CLASS: Record<string, string> = {
  recording: "console-state-recording", paused: "console-state-paused", ready: "console-state-ready", take: "console-state-take",
};

/**
 * The post as the narrator reads it: its Markdown rendered, with what is not read aloud (code blocks,
 * images) dimmed so the place is kept. Without Markdown, the plain script. Memoized: the timer
 * re-renders the page several times a second.
 */
const Script = memo(function Script({ post }: { post: PostScript }) {
  const paragraphs = useMemo(
    () => post.script.split(/\n{2,}/).map((p) => p.trim()).filter((p, n) => p && !(n === 0 && p === post.title.trim())),
    [post.script, post.title]);
  if (post.markdown?.trim()) {
    return (
      <article className="script script-md" aria-label="Script">
        {/* Raw HTML in a post is not rendered: skipHtml drops it, and nothing here sets inner HTML. */}
        <Markdown remarkPlugins={[remarkGfm]} skipHtml components={SCRIPT_PARTS}>{post.markdown}</Markdown>
      </article>
    );
  }
  if (paragraphs.length === 0) return <p className="record-empty">This post has no text to read.</p>;
  return (
    <article className="script" aria-label="Script">
      {paragraphs.map((p, n) => <p key={n}>{p}</p>)}
    </article>
  );
});

const SCRIPT_PARTS: Components = {
  // A link opens beside the recording, never in place of it.
  a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>,
  // Images are not read, and a post's relative image paths would not load here anyway.
  img: ({ alt }) => <span className="script-aside">Image{alt ? `: ${alt}` : ""}</span>,
  pre: ({ children }) => (
    <figure className="script-code">
      <figcaption className="script-aside">Code, not read aloud</figcaption>
      <pre>{children}</pre>
    </figure>
  ),
};
