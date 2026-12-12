import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Card, Container, EmptyState, ErrorState, Skeleton, Spinner, StatusBadge, cx, type StatusBadgeTone } from "@readysetcloud/ui";
import { uploadProblem, type ApiClient, type TrackStatus, type TrackSummary } from "../api/types";
import { trackHref } from "../router";
import { AlertIcon, CheckIcon, UploadIcon, WaveIcon } from "./icons";

interface Upload {
  id: number;
  name: string;
  progress: number;
  error?: string;
  trackId?: string;
}

/** The list as last loaded, so coming back from a recording shows it at once while it is fetched again. */
let lastTracks: TrackSummary[] | undefined;
/** Called when the user signs out, so the next person on this tab never sees the previous list. */
export function forgetTracks() { lastTracks = undefined; }

export function TrackList({ api }: { api: ApiClient }) {
  const [tracks, setTracks] = useState<TrackSummary[] | undefined>(lastTracks);
  const [loadError, setLoadError] = useState<string>();
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const nextId = useRef(1);
  const dragDepth = useRef(0);

  const refresh = useCallback(() => {
    api.listTracks().then((list) => { lastTracks = list; setTracks(list); setLoadError(undefined); })
      .catch((error: unknown) => setLoadError(error instanceof Error ? error.message : String(error)));
  }, [api]);
  useEffect(refresh, [refresh]);

  const update = (id: number, change: Partial<Upload>) =>
    setUploads((list) => list.map((u) => (u.id === id ? { ...u, ...change } : u)));

  function start(files: Iterable<File>) {
    for (const file of files) {
      const id = nextId.current++;
      const problem = uploadProblem(file);
      setUploads((list) => [...list, { id, name: file.name, progress: 0, error: problem }]);
      if (problem) continue;
      api.uploadTrack(file, (progress) => update(id, { progress }))
        .then((track) => { update(id, { progress: 1, trackId: track.trackId }); refresh(); })
        .catch((error: unknown) => update(id, { error: error instanceof Error ? error.message : String(error) }));
    }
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
          <span className="font-semibold">{dragging ? "Drop to upload" : "Drop audio here, or choose a file"}</span>
          <span className="text-sm text-muted-foreground">WAV, MP3, M4A or FLAC, up to 1 GB</span>
        </button>
        <input ref={input} type="file" hidden multiple accept="audio/*,.wav,.mp3,.m4a,.flac"
          onChange={(e) => { if (e.target.files) start(e.target.files); e.target.value = ""; }} />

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
            <Card className="track-list">
              <ul>
                {tracks.map((t) => (
                  <li key={t.trackId}>
                    <a className="track-row" href={trackHref(t.trackId)}>
                      <span className="track-icon"><WaveIcon /></span>
                      <span className="min-w-0 truncate font-semibold">{t.filename}</span>
                      <span className="track-date">{formatDate(t.createdAt)}</span>
                      <TrackStatusBadge status={t.status} uploading={uploading.has(t.filename) && t.status === "UPLOADING"} />
                    </a>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </section>
      </Container>
    </main>
  );
}

const STATUS: Record<TrackStatus, { label: string; tone: StatusBadgeTone }> = {
  UPLOADING: { label: "Upload not finished", tone: "neutral" },
  UPLOADED: { label: "Not enhanced", tone: "neutral" },
  ENHANCING: { label: "Enhancing", tone: "warning" },
  ENHANCED: { label: "Enhanced", tone: "success" },
  FAILED: { label: "Failed", tone: "error" },
};

function TrackStatusBadge({ status, uploading }: { status: TrackStatus; uploading?: boolean }) {
  const { label, tone } = uploading ? { label: "Uploading", tone: "primary" as const } : STATUS[status];
  return (
    <StatusBadge tone={tone} role="none" icon={status === "ENHANCING" || uploading ? <Spinner /> : undefined}>{label}</StatusBadge>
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
