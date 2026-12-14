// Record a narration in the app: pick the microphone, watch its level, read the post from the screen,
// and upload the take when done. Started from a blog post, the recording is created already linked to it.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Card, Container, Select, Skeleton, Spinner } from "@readysetcloud/ui";
import type { ApiClient, PostScript } from "../api/types";
import { useRecorder } from "../recorder/useRecorder";
import { trackHref } from "../router";
import { formatTime } from "../transcript/timeline";
import { AlertIcon, BackIcon, DownloadIcon, MicIcon, PauseIcon, RecordIcon, RestoreIcon, StopIcon, UploadIcon } from "./icons";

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
  const meter = useRef<HTMLDivElement>(null);
  useEffect(() => {
    recorder.onLevel((position) => { if (meter.current) meter.current.style.clipPath = `inset(0 ${((1 - position) * 100).toFixed(1)}% 0 0)`; });
  });

  const [take, setTake] = useState<{ file: File; url: string }>();
  const [progress, setProgress] = useState<number>();
  const [uploadError, setUploadError] = useState<string>();
  useEffect(() => () => { if (take) URL.revokeObjectURL(take.url); }, [take]);

  const stop = () => {
    const file = recorder.stop();
    if (file) setTake({ file, url: URL.createObjectURL(file) });
    else recorder.discard();
  };
  const again = () => { setTake(undefined); setUploadError(undefined); recorder.discard(); };
  const upload = () => {
    if (!take) return;
    setUploadError(undefined);
    setProgress(0);
    api.uploadTrack(take.file, setProgress, contentId && post ? contentId : undefined)
      .then((track) => { recorder.uploaded(); location.hash = trackHref(track.trackId); })
      .catch((e: unknown) => { setProgress(undefined); setUploadError(e instanceof Error ? e.message : String(e)); });
  };

  // Space starts, pauses and resumes, unless focus is on something that uses the key itself.
  const act = useRef(() => {});
  act.current = () => {
    if (state === "ready" && !take) recorder.start();
    else if (state === "recording") recorder.pause();
    else if (state === "paused") recorder.resume();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== " " || e.repeat || (e.target as HTMLElement).closest("input, textarea, select, button, a, audio")) return;
      e.preventDefault();
      act.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const live = state === "recording" || state === "paused";
  const waitingForPost = !!contentId && !post && !postError;

  return (
    <main>
      <Container className="page record-page">
        <a className="back-link" href="#/"><BackIcon /> All recordings</a>
        <h1 className="page-title">{contentId ? (post?.title ?? (postError ? "Record" : <Skeleton width="60%" height="2.25rem" />)) : "Record"}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {contentId ? "Read the post below. The recording is linked to it when you upload." : "Record straight from your microphone. You can link a blog post afterward."}
        </p>
        {postError && <Alert variant="error" className="mt-3">{postError} You can still record; link the post afterward.</Alert>}

        <Card className="recorder" role="region" aria-label="Recorder">
          {state === "blocked" ? (
            <div className="recorder-blocked">
              <Alert variant="error">{recorder.problem}</Alert>
              <Button onClick={recorder.retry}><MicIcon /> Try again</Button>
            </div>
          ) : take ? (
            <div className="recorder-review">
              <p className="recorder-status"><strong>{formatTime(recorder.seconds)} recorded.</strong> Listen back, then upload it or record again.</p>
              <audio className="recorder-audio" src={take.url} controls preload="metadata" />
              {uploadError && <Alert variant="error">{uploadError}</Alert>}
              {progress !== undefined ? (
                <div className="recorder-upload" role="status">
                  <span className="text-sm">Uploading… {Math.round(progress * 100)}%</span>
                  <div className="progress" role="progressbar" aria-label="Uploading the recording" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
                    <div className="bg-primary-600" style={{ transform: `scaleX(${progress})` }} />
                  </div>
                </div>
              ) : (
                <div className="recorder-buttons">
                  <Button onClick={upload}><UploadIcon /> {uploadError ? "Try the upload again" : "Upload and enhance"}</Button>
                  <Button variant="secondary" onClick={again}><RestoreIcon /> Record again</Button>
                  <a className="recorder-save" href={take.url} download={take.file.name}><DownloadIcon size={16} /> Save a copy</a>
                </div>
              )}
            </div>
          ) : (
            <>
              <div className="recorder-setup">
                <Select label="Microphone" value={recorder.deviceId} disabled={live || state === "starting"} onChange={(e) => recorder.choose(e.target.value)}>
                  {recorder.microphones.length === 0 && <option value="">{state === "starting" ? "Opening the microphone…" : "Default microphone"}</option>}
                  {recorder.microphones.map((mic) => <option key={mic.deviceId} value={mic.deviceId}>{mic.label}</option>)}
                </Select>
                <div className="recorder-level">
                  <span className="recorder-level-label">Level{recorder.clipped && <strong className="recorder-clipped"><AlertIcon size={14} /> Too loud: it clipped</strong>}</span>
                  <div className="meter" role="img" aria-label="Microphone level"><div className="meter-fill" ref={meter} /></div>
                  <span className="recorder-hint">Speak normally: the bar should reach past the middle without touching the end.</span>
                </div>
              </div>
              <div className="recorder-transport">
                <span className={`recorder-time${state === "recording" ? " recorder-time-live" : ""}`} role="timer" aria-label="Recorded time">
                  {state === "recording" && <span className="recorder-dot" />}{formatTime(recorder.seconds)}
                </span>
                {state === "starting" ? <span className="recorder-status" role="status"><Spinner /> Opening the microphone…</span>
                  : !live ? <Button onClick={recorder.start} disabled={waitingForPost}><RecordIcon /> Record</Button>
                  : (
                    <>
                      {state === "recording"
                        ? <Button variant="secondary" onClick={recorder.pause}><PauseIcon /> Pause</Button>
                        : <Button onClick={recorder.resume}><RecordIcon /> Resume</Button>}
                      <Button variant={state === "paused" ? "secondary" : "primary"} onClick={stop}><StopIcon /> Finish</Button>
                    </>
                  )}
                {state === "paused" && <span className="recorder-status">Paused</span>}
                <span className="recorder-keys"><kbd>Space</kbd> {live ? "pause and resume" : "start"}</span>
              </div>
              {live && <p className="recorder-hint">Flubbed a line? Keep going and read it again. Earlier takes are suggested as cuts after upload.</p>}
            </>
          )}
        </Card>

        {contentId && !postError && (post ? <Script text={post.script} title={post.title} /> : <div className="script"><Skeleton width="100%" height="8rem" /></div>)}
      </Container>
    </main>
  );
}

/** The post as the narrator reads it. Memoized: the timer re-renders the page several times a second. */
const Script = memo(function Script({ text, title }: { text: string; title: string }) {
  // A post that opens with its own title as a heading: the page already shows it.
  const paragraphs = useMemo(() => text.split(/\n{2,}/).map((p) => p.trim()).filter((p, n) => p && !(n === 0 && p === title.trim())), [text, title]);
  if (paragraphs.length === 0) return <p className="script script-empty">This post has no text to read.</p>;
  return (
    <article className="script" aria-label="Script">
      {paragraphs.map((p, n) => <p key={n}>{p}</p>)}
    </article>
  );
});
