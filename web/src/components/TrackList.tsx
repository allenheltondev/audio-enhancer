import { useCallback, useEffect, useRef, useState } from "react";
import { uploadProblem, type ApiClient, type TrackSummary } from "../api/types";
import { trackHref } from "../router";
import { AlertIcon, CheckIcon, UploadIcon, WaveIcon } from "./icons";
import { StatusBadge } from "./StatusBadge";

interface Upload {
  id: number;
  name: string;
  progress: number;
  error?: string;
  trackId?: string;
}

export function TrackList({ api }: { api: ApiClient }) {
  const [tracks, setTracks] = useState<TrackSummary[]>();
  const [loadError, setLoadError] = useState<string>();
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const nextId = useRef(1);
  const dragDepth = useRef(0);

  const refresh = useCallback(() => {
    api.listTracks().then((list) => { setTracks(list); setLoadError(undefined); })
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
    <main className="page" {...dragProps}>
      <div className="page-head">
        <h1>Recordings</h1>
      </div>

      <button type="button" className={`dropzone${dragging ? " active" : ""}`} onClick={() => input.current?.click()}>
        <span className="dropzone-icon"><UploadIcon /></span>
        <span className="dropzone-title">{dragging ? "Drop to upload" : "Drop audio here, or choose a file"}</span>
        <span className="dropzone-hint">WAV, MP3, M4A or FLAC, up to 1 GB</span>
      </button>
      <input ref={input} type="file" hidden multiple accept="audio/*,.wav,.mp3,.m4a,.flac"
        onChange={(e) => { if (e.target.files) start(e.target.files); e.target.value = ""; }} />

      {uploads.length > 0 && (
        <ul className="uploads" aria-label="Uploads">
          {uploads.map((u) => (
            <li key={u.id} className={u.error ? "upload failed" : u.trackId ? "upload done" : "upload"}>
              <div className="upload-row">
                <span className="upload-name">{u.name}</span>
                <span className="upload-state">
                  {u.error ? <><AlertIcon /> Failed</> : u.trackId ? <a href={trackHref(u.trackId)}><CheckIcon /> Uploaded, open</a> : `${Math.round(u.progress * 100)}%`}
                </span>
                {(u.error || u.trackId) && (
                  <button className="link-button" aria-label={`Dismiss ${u.name}`} onClick={() => setUploads((list) => list.filter((x) => x.id !== u.id))}>Dismiss</button>
                )}
              </div>
              {u.error ? <p className="upload-error">{u.error}</p> : (
                <div className="progress" role="progressbar" aria-valuenow={Math.round(u.progress * 100)} aria-valuemin={0} aria-valuemax={100}>
                  <div style={{ transform: `scaleX(${u.progress})` }} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      <section className="track-list" aria-label="Your recordings">
        {loadError ? (
          <div className="empty"><AlertIcon /> {loadError} <button className="link-button" onClick={refresh}>Retry</button></div>
        ) : !tracks ? (
          <ul>{[0, 1, 2].map((i) => <li key={i} className="track-row skeleton" />)}</ul>
        ) : tracks.length === 0 ? (
          <div className="empty">No recordings yet. Upload one to get started.</div>
        ) : (
          <ul>
            {tracks.map((t) => (
              <li key={t.trackId}>
                <a className="track-row" href={trackHref(t.trackId)}>
                  <span className="track-icon"><WaveIcon /></span>
                  <span className="track-name">{t.filename}</span>
                  <span className="track-date">{formatDate(t.createdAt)}</span>
                  <StatusBadge status={t.status} uploading={uploading.has(t.filename) && t.status === "UPLOADING"} />
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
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
