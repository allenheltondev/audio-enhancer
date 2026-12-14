import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Card, Container, EmptyState, ErrorState, Skeleton, Spinner, StatusBadge, cx, type StatusBadgeTone } from "@readysetcloud/ui";
import { uploadProblem, type ApiClient, type BlogPost, type TrackSummary } from "../api/types";
import { recordHref, trackHref } from "../router";
import { deleteSession, listSessions, loadChunks, type RecordingSession } from "../recorder/store";
import { recordingName, wavFile } from "../recorder/wav";
import { formatTime } from "../transcript/timeline";
import { AlertIcon, CheckIcon, LinkIcon, MicIcon, UploadIcon, WaveIcon } from "./icons";
import { PostPicker } from "./PostLink";

interface Upload {
  id: number;
  name: string;
  progress: number;
  error?: string;
  trackId?: string;
}

/** The list as last loaded, so coming back from a recording shows it at once while it is fetched again. */
let lastTracks: TrackSummary[] | undefined;
let lastBooked = false;
/** Called when the user signs out, so the next person on this tab never sees the previous list. */
export function forgetTracks() { lastTracks = undefined; }

export function TrackList({ api }: { api: ApiClient }) {
  const [tracks, setTracks] = useState<TrackSummary[] | undefined>(lastTracks);
  const [loadError, setLoadError] = useState<string>();
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [dragging, setDragging] = useState(false);
  const [bookedEnabled, setBookedEnabled] = useState(lastBooked);
  /** The post the next upload narrates, when the user started from one. */
  const [post, setPost] = useState<BlogPost>();
  const [picking, setPicking] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const nextId = useRef(1);
  const dragDepth = useRef(0);

  const refresh = useCallback(() => {
    api.listTracks().then((list) => { lastTracks = list.tracks; lastBooked = list.bookedEnabled; setTracks(list.tracks); setBookedEnabled(list.bookedEnabled); setLoadError(undefined); })
      .catch((error: unknown) => setLoadError(error instanceof Error ? error.message : String(error)));
  }, [api]);
  useEffect(refresh, [refresh]);

  const update = (id: number, change: Partial<Upload>) =>
    setUploads((list) => list.map((u) => (u.id === id ? { ...u, ...change } : u)));

  /** Recordings made here that were never uploaded: a closed tab or a crash mid-take. */
  const [unfinished, setUnfinished] = useState<RecordingSession[]>([]);
  useEffect(() => { void listSessions().then(setUnfinished); }, []);
  const forget = (session: RecordingSession) => {
    void deleteSession(session.id);
    setUnfinished((list) => list.filter((s) => s.id !== session.id));
  };
  const recover = async (session: RecordingSession) => {
    const chunks = await loadChunks(session.id);
    if (chunks.length === 0) return forget(session);
    const file = wavFile(chunks, session.sampleRate, recordingName(session.postTitle, new Date(session.startedAt)));
    setUnfinished((list) => list.filter((s) => s.id !== session.id));
    start([file], session.contentId, () => void deleteSession(session.id));
  };

  function start(files: Iterable<File>, contentId = post?.contentId, uploaded?: () => void) {
    for (const file of files) {
      const id = nextId.current++;
      const problem = uploadProblem(file);
      setUploads((list) => [...list, { id, name: file.name, progress: 0, error: problem }]);
      if (problem) continue;
      api.uploadTrack(file, (progress) => update(id, { progress }), contentId)
        .then((track) => { update(id, { progress: 1, trackId: track.trackId }); uploaded?.(); refresh(); })
        .catch((error: unknown) => update(id, { error: error instanceof Error ? error.message : String(error) }));
    }
    setPost(undefined); // one post, one upload
  }

  const hasFiles = (event: React.DragEvent) => event.dataTransfer.types.includes("Files");
  const dragProps = {
    onDragEnter: (e: React.DragEvent) => { if (hasFiles(e)) { dragDepth.current++; setDragging(true); } },
    onDragLeave: (e: React.DragEvent) => { if (hasFiles(e) && --dragDepth.current <= 0) { dragDepth.current = 0; setDragging(false); } },
    onDragOver: (e: React.DragEvent) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } },
    onDrop: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      start(e.dataTransfer.files);
    },
  };

  const uploading = new Set(uploads.filter((u) => !u.trackId && !u.error).map((u) => u.name));

  return (
    <main {...dragProps}>
      <Container className="page">
        <h1 className="page-title">Recordings</h1>

        <button type="button" className={cx("dropzone", dragging && "dropzone-active")} onClick={() => input.current?.click()}>
          <span className="dropzone-icon"><UploadIcon /></span>
          <span className="font-semibold">{dragging ? "Drop to upload" : post ? `Drop the narration of “${post.title}”, or choose a file` : "Drop audio here, or choose a file"}</span>
          <span className="text-sm text-muted-foreground">WAV, MP3, M4A or FLAC, up to 1 GB</span>
        </button>
        <input ref={input} type="file" hidden multiple accept="audio/*,.wav,.mp3,.m4a,.flac"
          onChange={(e) => { if (e.target.files) start(e.target.files); e.target.value = ""; }} />

        <p className="start-from-post">
          {post ? (
            <>
              <LinkIcon />
              <span className="min-w-0">Narrating <strong>{post.title}</strong>. Record it here, or upload a file above.</span>
              <a className="btn btn-primary btn-sm" href={recordHref(post.contentId)}><MicIcon size={16} /> Record it now</a>
              <Button variant="ghost" size="sm" onClick={() => setPicking(true)}>Change</Button>
              <Button variant="ghost" size="sm" onClick={() => setPost(undefined)}>Clear</Button>
            </>
          ) : (
            <>
              <span>No file yet?</span>
              <a className="btn btn-secondary btn-sm" href={recordHref()}><MicIcon size={16} /> Record</a>
              {bookedEnabled && <Button variant="secondary" size="sm" onClick={() => setPicking(true)}><LinkIcon /> Start from a blog post</Button>}
            </>
          )}
        </p>
        {unfinished.map((session) => (
          <div key={session.id} className="unfinished card" role="status">
            <span className="min-w-0">
              <strong>An unfinished recording was saved</strong>: {formatTime(session.frames / session.sampleRate)}
              {session.postTitle ? <> of <em>{session.postTitle}</em></> : null}, from {new Date(session.startedAt).toLocaleString()}.
            </span>
            <Button size="sm" onClick={() => void recover(session)}><UploadIcon /> Upload it</Button>
            <Button variant="ghost" size="sm" onClick={() => forget(session)}>Discard</Button>
          </div>
        ))}
        {picking && (
          <PostPicker api={api} current={post?.contentId} heading="Start from a blog post" onClose={() => setPicking(false)}
            onPick={(picked) => { setPost(picked); setPicking(false); }} />
        )}

        {uploads.length > 0 && (
          <ul className="mt-3 grid gap-2" aria-label="Uploads">
            {uploads.map((u) => (
              <li key={u.id} className="card px-4 py-3">
                <div className="flex items-center gap-3 text-sm">
                  <span className="min-w-0 flex-1 truncate font-semibold">{u.name}</span>
                  {u.error ? <StatusBadge tone="error" icon={<AlertIcon />}>Failed</StatusBadge>
                    : u.trackId ? <a className="inline-flex items-center gap-1 font-semibold text-success-700 no-underline hover:underline" href={trackHref(u.trackId)}><CheckIcon /> Uploaded, open</a>
                    : <span className="font-mono text-xs text-muted-foreground">{Math.round(u.progress * 100)}%</span>}
                  {(u.error || u.trackId) && (
                    <Button variant="ghost" size="sm" aria-label={`Dismiss ${u.name}`}
                      onClick={() => setUploads((list) => list.filter((x) => x.id !== u.id))}>Dismiss</Button>
                  )}
                </div>
                {u.error ? <p className="mt-1.5 text-sm text-error-600">{u.error}</p> : (
                  <div className="progress" role="progressbar" aria-label={`Uploading ${u.name}`}
                    aria-valuenow={Math.round(u.progress * 100)} aria-valuemin={0} aria-valuemax={100}>
                    <div className={u.trackId ? "bg-success-500" : "bg-primary-600"} style={{ transform: `scaleX(${u.progress})` }} />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}

        <section className="mt-8" aria-label="Your recordings">
          {loadError ? (
            <ErrorState heading="Couldn't load your recordings" message={loadError} action={{ label: "Retry", onClick: refresh }} />
          ) : !tracks ? (
            <Card className="track-list">{[0, 1, 2].map((i) => <div key={i} className="track-row"><Skeleton height="2.25rem" /></div>)}</Card>
          ) : tracks.length === 0 ? (
            <Card><EmptyState icon={<WaveIcon size={28} />} title="No recordings yet" description="Upload one to get started." /></Card>
          ) : (
            <>
              <Totals tracks={tracks} />
              <Card className="track-list">
                <ul>
                  {tracks.map((t) => (
                    <li key={t.trackId}>
                      <a className="track-row" href={trackHref(t.trackId)}>
                        <span className="track-icon"><WaveIcon /></span>
                        <span className="track-name">
                          <span className="truncate font-semibold">{t.postTitle ?? t.filename}</span>
                          <span className="track-sub truncate">{t.postTitle ? `${t.filename} · ` : ""}{formatDate(t.createdAt)}</span>
                        </span>
                        <TrackLength track={t} />
                        <StageBadge track={t} uploading={uploading.has(t.filename) && t.status === "UPLOADING"} />
                      </a>
                    </li>
                  ))}
                </ul>
              </Card>
            </>
          )}
        </section>
      </Container>
    </main>
  );
}

type Stage = { label: string; tone: StatusBadgeTone; working?: boolean; done?: boolean };

/** The one thing to know about a recording in the list: what is happening, or what it is waiting for. */
function stageOf(t: TrackSummary): Stage {
  if (t.status === "FAILED" || t.transcriptStatus === "FAILED" || t.proofreadStatus === "FAILED" || t.exportStatus === "FAILED" || t.publishStatus === "FAILED") {
    return { label: "Needs attention", tone: "error" };
  }
  if (t.status === "UPLOADING") return { label: "Upload not finished", tone: "neutral" };
  if (t.status === "ENHANCING") return { label: "Enhancing", tone: "warning", working: true };
  if (t.transcriptStatus === "TRANSCRIBING") return { label: "Transcribing", tone: "warning", working: true };
  if (t.proofreadStatus === "RUNNING") return { label: "Proofreading", tone: "warning", working: true };
  if (t.exportStatus === "RUNNING") return { label: "Exporting", tone: "warning", working: true };
  if (t.transcriptStatus !== undefined && t.transcriptStatus !== "READY") return { label: "No transcript yet", tone: "neutral" };
  if (t.publishStatus === "PENDING") return { label: "Publishing", tone: "warning", working: true };
  if (t.publishCurrent) return { label: "Published", tone: "success", done: true };
  if (t.exportCurrent) return { label: "Exported", tone: "success", done: true };
  if (t.edited || t.exportStatus === "READY") return { label: "Ready to export", tone: "primary" };
  return { label: "Ready to edit", tone: "neutral" };
}

function StageBadge({ track, uploading }: { track: TrackSummary; uploading?: boolean }) {
  const { label, tone, working } = uploading ? { label: "Uploading", tone: "primary" as const, working: true } : stageOf(track);
  return <StatusBadge tone={tone} role="none" icon={working ? <Spinner /> : undefined}>{label}</StatusBadge>;
}

/** The recording's length, and what the edits bring it to. */
function TrackLength({ track }: { track: TrackSummary }) {
  if (track.duration === undefined) return <span className="track-length" />;
  const changed = track.editedDuration !== undefined && Math.abs(track.editedDuration - track.duration) >= 0.5;
  return (
    <span className="track-length" aria-label={changed
      ? `${formatTime(track.duration)} recorded, ${formatTime(track.editedDuration!)} after edits` : `${formatTime(track.duration)} long`}>
      {changed ? <><s>{formatTime(track.duration)}</s> {formatTime(track.editedDuration!)}</> : formatTime(track.duration)}
    </span>
  );
}

/** Three numbers for a narrator: what is left to finish, what is done, and how much audio that is. */
function Totals({ tracks }: { tracks: TrackSummary[] }) {
  const exported = tracks.filter((t) => stageOf(t).done);
  const minutes = Math.round(exported.reduce((sum, t) => sum + (t.editedDuration ?? t.duration ?? 0), 0) / 60);
  const items: [string, string | number][] = [
    ["To finish", tracks.length - exported.length],
    ["Finished", exported.length],
    ["Narration finished", `${minutes} min`],
  ];
  return (
    <dl className="track-totals">
      {items.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
  );
}

export function formatDate(iso: string): string {
  const date = new Date(iso);
  const minutes = (Date.now() - date.getTime()) / 60_000;
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${Math.floor(minutes)} min ago`;
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: sameYear ? undefined : "numeric" })
    + (minutes < 60 * 24 * 7 ? `, ${date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}` : "");
}
