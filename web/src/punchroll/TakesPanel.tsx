// The takes of a punch-in, a row each: its name, length and trim, where its upload stands, and what can be
// done with it. Recording is the page's: it plays the lead-in, captures, and reports to the TakeManager.
// This list follows the manager, so an upload that ends later or a take that is cut off shows up by itself.
import { useEffect, useId, useState } from "react";
import { Button, Card, EmptyState, Spinner, StatusBadge, type StatusBadgeTone } from "@readysetcloud/ui";
import { MicIcon, UploadIcon } from "../components/icons";
import { preciseTime } from "../timeline/geometry";
import { isFinished, type Take, type TakeManager, type TakeStatus } from "./takeManager";

const STATUS: Record<TakeStatus, { label: string; tone: StatusBadgeTone; working?: boolean }> = {
  recording: { label: "Recording", tone: "warning", working: true },
  interrupted: { label: "Interrupted", tone: "error" },
  local: { label: "Not uploaded", tone: "neutral" },
  uploading: { label: "Uploading", tone: "primary", working: true },
  uploaded: { label: "Uploaded", tone: "success" },
  failed: { label: "Upload failed", tone: "error" },
};
/** The step of the trim sliders, and the least of a take they leave (seconds). */
const TRIM_STEP = 0.01;
const TRIM_MIN = 0.1;
/** A take this long (seconds) is work, so discarding it asks first, as on the recording page. */
const CONFIRM_FROM = 10;

interface Props {
  takes: TakeManager;
  /** Starts another take: the page rehearses the lead-in, then captures. */
  onRecord(): void;
}

export function TakesPanel({ takes, onRecord }: Props) {
  const [, setChanges] = useState(0);
  useEffect(() => {
    const update = () => setChanges((n) => n + 1);
    update(); // for what changed before this was listening
    return takes.subscribe(update);
  }, [takes]);
  const group = useId();
  const list = takes.list();
  const selectedId = takes.selected()?.id;

  return (
    <section aria-label="Takes">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="card-title">Takes</h2>
        <Button size="sm" disabled={list.some((take) => take.status === "recording")} onClick={onRecord}>
          <MicIcon size={16} /> {list.length ? "Record another take" : "Record a take"}
        </Button>
      </div>
      <Card className="track-list mt-3 accent-primary-600">
        {list.length === 0 ? (
          <EmptyState icon={<MicIcon size={28} />} title="No takes yet" description="Record as many as you like, then pick the one to use." />
        ) : (
          <ul>
            {list.map((take) => <TakeRow key={take.id} takes={takes} take={take} selected={take.id === selectedId} group={group} />)}
          </ul>
        )}
      </Card>
    </section>
  );
}

function TakeRow({ takes, take, selected, group }: { takes: TakeManager; take: Take; selected: boolean; group: string }) {
  const { id, name, status, durationSeconds: duration, trimStartSeconds: start, trimEndSeconds: end } = take;
  const { label, tone, working } = STATUS[status];
  const finished = isFinished(take);
  const trimmed = start > 0 || end < duration;
  const note = status === "interrupted" ? "The recording was cut off before the take was finished. Discard it and record another." : take.error;
  const discard = () => {
    if (duration >= CONFIRM_FROM && !window.confirm(`Discard ${name}? It can't be brought back.`)) return;
    takes.discard(id);
  };
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <input type="radio" name={group} checked={selected} disabled={!finished} aria-label={`Use ${name}`} onChange={() => takes.select(id)} />
        {/* Renamed on leaving the field, which then shows the name that was kept: not a blank one. */}
        <input className="input min-w-40 flex-1" type="text" aria-label="Take name" defaultValue={name}
          onBlur={(e) => { e.target.value = takes.rename(id, e.target.value).name; }}
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
        {finished && (
          <span className="track-length" aria-label={trimmed ? `${preciseTime(duration)} recorded, ${preciseTime(end - start)} after trimming` : `${preciseTime(duration)} long`}>
            {trimmed ? <><s>{preciseTime(duration)}</s> {preciseTime(end - start)}</> : preciseTime(duration)}
          </span>
        )}
        <StatusBadge tone={tone} icon={working ? <Spinner /> : undefined}>{label}</StatusBadge>
        {status === "local" && <Button variant="secondary" size="sm" aria-label={`Upload ${name}`} onClick={() => void takes.uploadTake(id)}><UploadIcon size={16} /> Upload</Button>}
        {status === "failed" && <Button variant="secondary" size="sm" aria-label={`Retry uploading ${name}`} onClick={() => void takes.retryUpload(id)}>Retry</Button>}
        {/* A take being recorded is ended where it is recorded, or the microphone would stay open. */}
        {status !== "recording" && <Button variant="ghost" size="sm" aria-label={`Discard ${name}`} onClick={discard}>Discard</Button>}
      </div>
      {duration > 0 && (
        <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-sm" role="group" aria-label={`Trim ${name}`}>
          <TrimEdge label="Start" value={start} duration={duration} move={(x) => takes.setTrim(id, Math.min(x, end - TRIM_MIN), end)} />
          <TrimEdge label="End" value={end} duration={duration} move={(x) => takes.setTrim(id, start, Math.max(x, start + TRIM_MIN))} />
        </div>
      )}
      {note && <p className="mt-1.5 text-sm text-error-600">{note}</p>}
    </li>
  );
}

function TrimEdge({ label, value, duration, move }: { label: string; value: number; duration: number; move(seconds: number): void }) {
  return (
    <label className="flex min-w-56 flex-1 items-center gap-2">
      <span className="w-10">{label}</span>
      {/* Goes on to the first step past the end, or the end itself could not be reached; the manager keeps the trim inside. */}
      <input className="min-w-0 flex-1" type="range" min={0} max={Math.ceil(duration / TRIM_STEP) * TRIM_STEP} step={TRIM_STEP} value={value}
        aria-valuetext={preciseTime(value)} onChange={(e) => move(Number(e.target.value))} />
      <span className="font-mono text-xs text-muted-foreground" aria-hidden="true">{preciseTime(value)}</span>
    </label>
  );
}
