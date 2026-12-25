import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Button, Card, Container, EmptyState, ErrorState, Skeleton, Spinner } from "@readysetcloud/ui";
import type { ApiClient, Track } from "../api/types";
import { useTrack, useTranscript, type Action } from "../api/useTrack";
import type { EditorCheck } from "../inspection/checks";
import { InspectionPanel, inspectionChip } from "../inspection/InspectionPanel";
import { useInspection, type Inspection } from "../inspection/useInspection";
import { PlayerBar } from "../player/PlayerBar";
import { usePlayer } from "../player/usePlayer";
import { LONG_PAUSE_TARGET, editsDigest, findFillers, longPauses as findLongPauses } from "../transcript/cuts";
import { EditBar } from "../transcript/EditBar";
import { findWordIndex } from "../transcript/timeline";
import { TranscriptView } from "../transcript/TranscriptView";
import { useEdits } from "../transcript/useEdits";
import { useOffScript } from "../transcript/useOffScript";
import { isCut, wordsOf, type SuggestedEdit } from "../transcript/suggestions";
import { SuggestionsPanel } from "../transcript/SuggestionsPanel";
import { useSuggestions } from "../transcript/useSuggestions";
import { RehearsalPanel } from "../punchroll/RehearsalPanel";
import { selectionFromWords, type Selection } from "../punchroll/rehearsal";
import { usePunchRehearsal } from "../punchroll/usePunchRehearsal";
import { Timeline } from "../timeline/Timeline";
import { ExportPanel } from "./ExportPanel";
import { nextStep, type NextStep, type NextTarget } from "./nextStep";
import { PostLink } from "./PostLink";
import { BackIcon, CheckIcon, DownloadIcon, InspectIcon, LinkIcon, PenIcon, SparkleIcon, TextIcon, UploadIcon } from "./icons";
import { formatDate } from "./TrackList";

export function TrackPage({ api, trackId, checks }: { api: ApiClient; trackId: string; checks: readonly EditorCheck[] }) {
  const { track, loadError, reload, run, pending, actionError, revertCorrections, setPost } = useTrack(api, trackId);
  const revertCorrection = useCallback((index: number) => revertCorrections([index]), [revertCorrections]);
  const transcript = useTranscript(api, track, reload);
  const words = transcript.transcript?.words;
  const edits = useEdits(api, trackId, words, track?.cuts, track?.inserts);
  const player = usePlayer({ original: track?.rawUrl, enhanced: track?.enhancedUrl },
    { onExpired: () => void reload(), cuts: edits.cuts, inserts: edits.inserts });
  const activeIndex = useMemo(() => (words ? findWordIndex(words, player.time) : -1), [words, player.time]);
  const fillers = useMemo(() => (words ? findFillers(words) : []), [words]);
  const remainingFillers = fillers.filter((i) => !edits.deleted.has(i));
  const longPauses = useMemo(() => (words ? findLongPauses(words, edits.state) : []), [words, edits.state]);
  const offScript = useOffScript(api, track, words);
  const offScriptSet = useMemo(() => new Set(offScript.flagged), [offScript.flagged]);
  const suggestions = useSuggestions(api, track, words, offScript.flagged);
  const punch = usePunchRehearsal(player);
  const [punchOpen, setPunchOpen] = useState(false);
  const rerecord = useCallback((selection: { ok: true; selection: Selection } | { ok: false; code: string; message: string }) => {
    if (!selection.ok) { setNotice(selection.message); return; }
    setPunchOpen(true);
    const total = player.duration || (words?.length ? words[words.length - 1]!.end : 0);
    void punch.start({ selection: selection.selection, duration: total, cuts: edits.cuts, inserts: edits.inserts });
  }, [punch.start, player.duration, words, edits.cuts, edits.inserts]);
  const [selectedId, setSelectedId] = useState<string>();
  const selectedEdit = suggestions.edits.find((edit) => edit.id === selectedId);
  const suggestedSet = useMemo(() => {
    const set = new Set<number>();
    for (const edit of suggestions.edits) if (!isCut(edit, edits.deleted)) for (const i of wordsOf(edit)) set.add(i);
    return set;
  }, [suggestions.edits, edits.deleted]);
  const focus = useMemo(() => (selectedEdit ? { first: selectedEdit.first, last: selectedEdit.last } : undefined), [selectedEdit?.first, selectedEdit?.last]);
  /** Selecting a suggestion brings its words into view in the transcript. */
  const selectSuggestion = useCallback((id: string) => {
    setSelectedId(id);
    const edit = suggestions.edits.find((e) => e.id === id);
    if (edit) document.querySelector(`.transcript [data-i="${edit.first}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [suggestions.edits]);
  const proofreading = track?.transcriptStatus === "READY" && track.proofreadStatus === "RUNNING";
  const openSuggestions = suggestions.edits.filter((edit) => !isCut(edit, edits.deleted));
  const currentDigest = editsDigest(edits.cuts, edits.inserts);
  /** Whether the edits moved on from what was published, or exported where publishing is off. */
  const outdated = track?.publishEnabled
    ? !!track.publication?.cutsDigest && track.publication.cutsDigest !== currentDigest
    : !!track?.export && track.export.cutsDigest !== currentDigest;
  const inspection = useInspection({ api, track, checks, source: player.source, duration: player.duration || (words?.at(-1)?.end ?? 0),
    words, cuts: edits.cuts, inserts: edits.inserts });
  const showSuggestions = !!words?.length;
  const [notice, setNotice] = useState<string>();
  const [timelineOpen, toggleTimeline] = useTimelineOpen();
  /** Bumped when the timeline moves the playhead, so the transcript scrolls to the active word. */
  const [reveal, setReveal] = useState(0);
  const timelineSeek = useCallback((time: number) => { player.seek(time); setReveal((n) => n + 1); }, [player.seek]);
  const showTimeline = timelineOpen && !!track?.rawUrl;
  // The page's bottom padding and the floating "Follow playback" button make room for the open timeline.
  useEffect(() => {
    const root = document.documentElement.style;
    root.setProperty("--dock-extra", showTimeline ? "var(--timeline-h)" : "0px");
    return () => { root.removeProperty("--dock-extra"); };
  }, [showTimeline]);
  /** The details the user opened or closed; until they choose, whichever step needs them is open. */
  const [panel, setPanel] = useState<Panel | null>();
  const openPanel = panel === undefined ? (track ? needsAttention(track) : undefined) : panel;
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  // Space plays and pauses, unless focus is on something that uses the key itself.
  // Ctrl/Cmd+Z undoes an edit; Shift+Ctrl/Cmd+Z (or Ctrl+Y) redoes it.
  const { undo, redo } = edits;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return;
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (key === "z" || (key === "y" && !e.shiftKey))) {
        e.preventDefault();
        setNotice(undefined);
        if (key === "y" || e.shiftKey) redo();
        else undo();
        return;
      }
      if (e.key !== " " || e.repeat) return;
      if ((e.target as HTMLElement).closest("button, a")) return;
      e.preventDefault();
      player.toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [player.toggle, undo, redo]);

  const publish = () => { setPanel("export"); void run("publish"); };

  return (
    <>
      <main>
        <Container className={`page track-page${showSuggestions ? " track-page-wide" : ""}`}>
          <a className="back-link" href="#/"><BackIcon /> All recordings</a>
          {loadError && !track ? (
            <ErrorState heading="Couldn't load this recording" message={loadError} action={{ label: "Retry", onClick: () => void reload() }} />
          ) : !track ? (
            <Skeleton width="60%" height="2.25rem" />
          ) : (
            <>
              <div className="track-head">
                <div className="min-w-0">
                  <h1 className="page-title track-title">{track.post?.title ?? track.filename}</h1>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {track.post ? `${track.filename} · ` : ""}Uploaded {formatDate(track.createdAt).replace(/^Just now$/, "just now")}
                  </p>
                </div>
                {track.publishEnabled && track.rawUrl && (
                  <PublishButton track={track} pending={!!pending.publish} unsaved={edits.saveState === "saving" || edits.saveState === "failed"}
                    outdated={!!track.publication?.cutsDigest && track.publication.cutsDigest !== currentDigest}
                    publish={publish} open={(which) => setPanel(which)} />
                )}
              </div>

              <StatusStrip track={track} inspection={checks.length > 0 && track.rawUrl ? inspection : undefined}
                open={openPanel} toggle={(panel) => setPanel(openPanel === panel ? null : panel)} />
              {track.rawUrl && (
                <NextStepLine step={nextStep({ track, openSuggestions: suggestions.loaded ? openSuggestions.length : 0, outdated })}
                  busy={!!pending.publish || edits.saveState === "saving"}
                  go={(target) => {
                    if (target === "review") {
                      // Select the first open suggestion and hand it the keyboard, so Enter and S work right away.
                      const id = openSuggestions[0]!.id;
                      selectSuggestion(id);
                      requestAnimationFrame(() => document.querySelector<HTMLElement>(`.suggestions-list [data-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true }));
                    }
                    else if (target === "publish") publish();
                    else setPanel(target);
                  }} />
              )}
              {openPanel === "sound" && (
                <div className="status-panel"><EnhanceCard track={track} pending={!!pending.enhance} error={actionError.enhance} run={run} /></div>
              )}
              {openPanel === "transcript" && (
                <div className="status-panel">
                  <TranscribeCard track={track} pending={!!pending.transcribe} error={actionError.transcribe} run={run}
                    proofreadPending={!!(pending.proofread || pending.revertProofread)} proofreadError={actionError.proofread ?? actionError.revertProofread} />
                </div>
              )}
              {openPanel === "post" && (
                <div className="status-panel">
                  <PostLink api={api} track={track} setPost={setPost} proofread={() => void run("proofread")} proofreadPending={!!pending.proofread} />
                </div>
              )}
              {openPanel === "inspection" && (
                <div className="status-panel"><InspectionPanel inspection={inspection} source={player.source} /></div>
              )}
              {openPanel === "export" && track.rawUrl && (
                <div className="status-panel">
                  <ExportPanel track={track} cuts={edits.cuts} inserts={edits.inserts} saveState={edits.saveState}
                    pending={!!pending.export} error={actionError.export} start={(options) => void run("export", options)}
                    publish={() => void run("publish")} publishPending={!!pending.publish} publishError={actionError.publish} />
                </div>
              )}

              {track.transcriptStatus === "READY" && (
                transcript.error ? (
                  <ErrorState heading="Couldn't load the transcript" message={transcript.error} action={{ label: "Retry", onClick: transcript.retry }} />
                ) : words ? (
                  words.length ? (
                    <div className={showSuggestions ? "edit-layout" : undefined}>
                     <div className="edit-main">
                      <EditBar canUndo={edits.canUndo} canRedo={edits.canRedo}
                        undo={() => { setNotice(undefined); undo(); }} redo={() => { setNotice(undefined); redo(); }}
                        notice={notice}
                        saveState={edits.saveState} retrySave={edits.retrySave}
                        actions={track.publishEnabled && track.rawUrl && <PublishButton size="sm" track={track} pending={!!pending.publish} unsaved={edits.saveState === "saving" || edits.saveState === "failed"}
                          outdated={outdated} publish={() => void run("publish") /* the panel is at the top of the page: leave the view alone */}
                          open={(p) => { setPanel(p); window.scrollTo({ top: 0, behavior: "smooth" }); }} />} />
                      {punchOpen && punch.snapshot.state !== "idle" && (
                        <RehearsalPanel snapshot={punch.snapshot} cancel={punch.cancel} retry={() => void punch.retry()} close={() => { punch.cancel(); setPunchOpen(false); }} />
                      )}
                      <TranscriptView onRerecord={(first, last) => rerecord(selectionFromWords(words, first, last))} words={words} activeIndex={activeIndex} playing={player.playing} state={edits.view} offScript={offScriptSet}
                        partly={edits.partly} reveal={reveal} suggested={suggestedSet} focus={focus} solo={!!track.post}
                        onWordClick={(i) => player.seek(words[i]!.start)} onRevert={revertCorrection}
                        onPause={(after, keep) => { setNotice(undefined); edits.setPauses([after], keep); }}
                        onInsert={(before, duration) => { setNotice(undefined); edits.setInsert(before, duration); }}
                        onEdit={(action, first, last) => {
                          setNotice(undefined);
                          const range = Array.from({ length: last - first + 1 }, (_, k) => first + k);
                          if (action === "delete") edits.remove(range);
                          else edits.restore(range);
                        }} />
                     </div>
                     {showSuggestions && (
                       <SuggestionsPanel words={words} edits={suggestions.edits} deleted={edits.deleted} skippedCount={suggestions.skippedCount}
                         proofread={track.proofreadStatus === "DONE"}
                         fillers={remainingFillers.length}
                         removeFillers={() => {
                           if (edits.remove(remainingFillers)) setNotice(`Removed ${remainingFillers.length} filler word${remainingFillers.length > 1 ? "s" : ""}.`);
                         }}
                         longPauses={longPauses.length}
                         shortenPauses={() => {
                           if (edits.setPauses(longPauses, LONG_PAUSE_TARGET)) setNotice(`Shortened ${longPauses.length} pause${longPauses.length > 1 ? "s" : ""} to ${LONG_PAUSE_TARGET}s.`);
                         }}
                         working={proofreading || (track.proofreadStatus === "DONE" && !suggestions.loaded)}
                         selected={selectedId} select={selectSuggestion}
                         cut={(edit: SuggestedEdit) => { setNotice(undefined); edits.remove(wordsOf(edit)); }}
                         restore={(edit) => { setNotice(undefined); edits.restore(wordsOf(edit)); }}
                         skip={(edit) => suggestions.skip(edit.id)} unskipAll={suggestions.unskipAll}
                         cutAll={(open) => {
                           if (edits.remove(open.flatMap(wordsOf))) setNotice(`Cut ${open.length} suggested edits.`);
                         }}
                         play={(edit) => { player.seek(Math.max(0, words[edit.first]!.start - 1.5)); player.play(); }} />
                     )}
                    </div>
                  ) : <Card><EmptyState icon={<TextIcon size={28} />} title="No speech was found in this recording." /></Card>
                ) : <TranscriptSkeleton />
              )}
              {track.transcriptStatus === "TRANSCRIBING" && <TranscriptSkeleton />}
            </>
          )}
        </Container>
      </main>
      <audio ref={player.audioRef} preload="auto" />
      <div className={`bottom-dock${showTimeline ? " bottom-dock-timeline" : ""}${showSuggestions ? " bottom-dock-wide" : ""}`}>
        {showTimeline && track && (
          <Timeline trackId={track.trackId} source={player.source}
            url={player.source === "enhanced" ? track.enhancedUrl : track.rawUrl}
            time={player.time} duration={player.duration || (words?.length ? words[words.length - 1]!.end : 0)} playing={player.playing}
            words={words} activeIndex={activeIndex} editable={edits.ready}
            state={edits.state} deleted={edits.deleted} partly={edits.partly} infos={edits.infos}
            change={(fn) => { setNotice(undefined); return edits.change(fn); }}
            setInsert={(before, duration) => { setNotice(undefined); return edits.setInsert(before, duration); }}
            seek={timelineSeek}
            onRerecord={(start, end) => rerecord({ ok: true, selection: { start, end } })} />
        )}
        <PlayerBar player={player} cuts={edits.cuts} inserts={edits.inserts} available={{ original: !!track?.rawUrl, enhanced: !!track?.enhancedUrl }}
          enhancedHint={track?.status === "ENHANCING" ? "Enhancement is still running" : "Enhance this recording to compare"}
          timeline={track?.rawUrl ? { open: timelineOpen, toggle: toggleTimeline } : undefined} />
      </div>
    </>
  );
}

type Panel = "sound" | "transcript" | "post" | "inspection" | "export";

const TIMELINE_KEY = "audio-enhancer.timeline";

/** Whether the timeline is open: closed until the user opens it, then remembered in this browser. */
function useTimelineOpen(): [boolean, () => void] {
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(TIMELINE_KEY) === "open"; } catch { return false; }
  });
  const toggle = useCallback(() => setOpen((o) => {
    try { localStorage.setItem(TIMELINE_KEY, o ? "closed" : "open"); } catch { /* private mode: not remembered */ }
    return !o;
  }), []);
  return [open, toggle];
}

/** The step that needs the user, if any: its details open by themselves. Everything else stays one line. */
function needsAttention(track: Track): Panel | undefined {
  if (track.status === "FAILED" || track.status === "UPLOADING") return "sound";
  if (track.transcriptStatus === "FAILED" || track.transcriptStatus === "NONE") return "transcript";
  if (track.transcriptStatus === "READY" && track.proofreadStatus === "FAILED") return "transcript";
  if (track.publication?.status === "FAILED" || track.export?.status === "FAILED") return "export";
  return undefined;
}

/** The last step of a session, always in reach: publishes, or leads to what is missing before it can. */
function PublishButton({ track, pending, unsaved, outdated, publish, open, size }: {
  size?: "sm"; track: Track; pending: boolean; unsaved: boolean; outdated: boolean; publish(): void; open(panel: Panel): void;
}) {
  const state = track.publication?.status;
  if (!track.post || !track.publishName) {
    return <Button size={size} variant="secondary" onClick={() => open("post")} title="The published file is named after the post"><LinkIcon /> Link a post to publish</Button>;
  }
  if (state === "DONE" && !outdated) {
    return <Button size={size} variant="secondary" onClick={() => open("export")} title={`Published as ${track.publication!.name}`}><CheckIcon /> Published</Button>;
  }
  const busy = pending || state === "PENDING";
  const blocked = unsaved || track.status === "ENHANCING" || (track.export?.status === "RUNNING" && state !== "PENDING");
  return (
    <Button size={size} loading={busy} disabled={blocked} onClick={publish}
      title={track.status === "ENHANCING" ? "Enhancement is still running" : blocked ? "Waiting for your edits to save or the running export to finish" : `Publish as ${track.publishName}`}>
      {!busy && <UploadIcon />} {state === "PENDING" ? "Publishing" : state === "DONE" ? "Publish again" : "Publish"}
    </Button>
  );
}

/** One line: where the recording is, and the one thing to do next. */
function NextStepLine({ step, busy, go }: { step: NextStep; busy: boolean; go(target: NextTarget): void }) {
  return (
    <p className="next-step" role="status">
      <span className="next-step-label">{step.tone === "done" ? "Done" : step.tone === "working" ? "In progress" : step.tone === "error" ? "Needs attention" : "Next"}</span>
      <span className={step.tone === "error" ? "next-step-error" : step.tone === "done" ? "next-step-done" : undefined}>{step.text}</span>
      {step.action && (
        <Button variant="secondary" size="sm" disabled={busy && step.action.target === "publish"} onClick={() => go(step.action!.target)}>{step.action.label}</Button>
      )}
    </p>
  );
}

type Tone = "working" | "done" | "error" | "idle";

/** The automatic steps as one row of chips; a chip opens that step's details and actions below the row. */
function StatusStrip({ track, inspection, open, toggle }: { track: Track; inspection?: Inspection; open: Panel | null | undefined; toggle(panel: Panel): void }) {
  const sound: [Tone, string] = track.status === "ENHANCING" ? ["working", "Enhancing"]
    : track.status === "ENHANCED" ? ["done", "Enhanced"]
    : track.status === "FAILED" ? ["error", "Enhancement failed"]
    : track.status === "UPLOADING" ? ["error", "Upload not finished"] : ["idle", "Not enhanced"];
  const n = track.corrections;
  const text: [Tone, string] = track.transcriptStatus === "TRANSCRIBING" ? ["working", "Transcribing"]
    : track.transcriptStatus === "FAILED" ? ["error", "Transcription failed"]
    : track.transcriptStatus !== "READY" ? ["idle", "No transcript"]
    : track.proofreadStatus === "RUNNING" ? ["working", "Proofreading"]
    : track.proofreadStatus === "FAILED" ? ["error", "Proofreading failed"]
    : track.proofreadStatus === "DONE" ? ["done", n ? `${n} correction${n > 1 ? "s" : ""}` : "Proofread"] : ["done", "Transcript ready"];
  const exported = track.export?.status;
  const chips: { panel: Panel; tone: Tone; label: string; icon: React.ReactNode }[] = [
    { panel: "sound", tone: sound[0], label: sound[1], icon: <SparkleIcon size={16} /> },
    { panel: "transcript", tone: text[0], label: text[1], icon: <TextIcon size={16} /> },
    ...(track.bookedEnabled || track.post
      ? [{ panel: "post" as const, tone: track.post ? "done" as const : "idle" as const, label: track.post?.title ?? "Link a blog post", icon: <LinkIcon size={16} /> }] : []),
    ...(inspection ? [{ panel: "inspection" as const, ...inspectionChip(inspection), icon: <InspectIcon size={16} /> }] : []),
    ...(track.rawUrl
      ? [{ panel: "export" as const, tone: exported === "RUNNING" || track.publication?.status === "PENDING" ? "working" as const
            : exported === "FAILED" || track.publication?.status === "FAILED" ? "error" as const : track.publication?.status === "DONE" ? "done" as const : "idle" as const,
          label: track.publication?.status === "PENDING" ? "Publishing" : exported === "RUNNING" ? "Exporting"
            : track.publication?.status === "DONE" ? "Published" : track.publishEnabled ? "Export & publish" : "Export", icon: <DownloadIcon size={16} /> }] : []),
  ];
  return (
    <div className="status-strip" role="group" aria-label="Processing and export">
      {chips.map(({ panel, tone, label, icon }) => (
        <button key={panel} type="button" className={`status-chip status-chip-${tone}`} aria-expanded={open === panel} onClick={() => toggle(panel)}>
          {tone === "working" ? <Spinner /> : icon}
          <span className="status-chip-label">{label}</span>
        </button>
      ))}
    </div>
  );
}

interface CardProps { track: Track; pending: boolean; error?: string; run(action: Action): void }

/** One line of a job's state: an icon (or spinner) and what is happening. */
function JobState({ icon, tone, children }: { icon?: React.ReactNode; tone?: "working" | "done" | "fixed"; children: React.ReactNode }) {
  return <p className={`job-state${tone ? ` job-state-${tone}` : ""}`} role={tone === "working" ? "status" : undefined}>{icon}<span>{children}</span></p>;
}

function EnhanceCard({ track, pending, error, run }: CardProps) {
  const button = (label: string) => (
    <Button loading={pending} onClick={() => run("enhance")}>{!pending && <SparkleIcon />} {label}</Button>
  );
  return (
    <Card className="job" role="region" aria-label="Enhancement">
      <h2 className="card-title job-title"><SparkleIcon /> Studio sound</h2>
      {track.status === "ENHANCING" ? (
        <JobState tone="working" icon={<Spinner />}>
          <strong>Enhancing.</strong> This can take several minutes, longer if a GPU has to start up first. You can leave this page and come back.
        </JobState>
      ) : track.status === "ENHANCED" ? (
        <JobState tone="done" icon={<CheckIcon />}>Enhanced. Switch between <em>Original</em> and <em>Enhanced</em> in the player to compare.</JobState>
      ) : track.status === "FAILED" ? (
        <>
          <Alert variant="error">{track.enhanceError ?? "Enhancement failed. Trying again often works."}</Alert>
          {button("Try again")}
        </>
      ) : (
        <>
          <JobState>{track.rawUrl ? "Remove noise and room echo, and rebuild a fuller voice." : "The upload did not finish. Upload the file again from the recordings page."}</JobState>
          {track.rawUrl && button("Enhance")}
        </>
      )}
      {error && <Alert variant="error">{error}</Alert>}
    </Card>
  );
}

function TranscribeCard({ track, pending, error, run, proofreadPending, proofreadError }: CardProps & { proofreadPending: boolean; proofreadError?: string }) {
  const button = (label: string) => (
    <Button variant="secondary" loading={pending} onClick={() => run("transcribe")}>{!pending && <TextIcon />} {label}</Button>
  );
  const status = track.transcriptStatus;
  return (
    <Card className="job" role="region" aria-label="Transcript">
      <h2 className="card-title job-title"><TextIcon /> Transcript</h2>
      {status === "TRANSCRIBING" ? (
        <JobState tone="working" icon={<Spinner />}><strong>Transcribing.</strong> This usually takes a minute or two.</JobState>
      ) : status === "READY" ? (
        <>
          <JobState tone="done" icon={<CheckIcon />}>Ready. Click any word to jump to it; select words and press Delete to cut them.</JobState>
          <Proofreading track={track} pending={proofreadPending} error={proofreadError} run={run} />
        </>
      ) : status === "FAILED" ? (
        <>
          <Alert variant="error">Transcription failed.</Alert>
          {button("Try again")}
        </>
      ) : (
        <>
          <JobState>Get a word-by-word transcript that follows along as you listen.</JobState>
          {button("Transcribe")}
        </>
      )}
      {error && <Alert variant="error">{error}</Alert>}
    </Card>
  );
}

/** Proofreading's state under a READY transcript, with its actions. */
function Proofreading({ track, pending, error, run }: CardProps) {
  const status = track.proofreadStatus;
  const n = track.corrections;
  const action = (label: string, which: Action) => (
    <Button variant="ghost" size="sm" disabled={pending} onClick={() => run(which)}>{label}</Button>
  );
  return (
    <div className="proofread" role="group" aria-label="Proofreading">
      {status === "RUNNING" ? (
        <JobState tone="working" icon={<Spinner />}>
          <strong>Proofreading…</strong> Fixing names and terms Transcribe misheard. You can keep editing.
        </JobState>
      ) : status === "DONE" ? (
        <>
          <JobState tone="fixed" icon={<PenIcon />}>{n
            ? <><strong>{n} correction{n > 1 ? "s" : ""}</strong>, underlined in the transcript. Hover one to see what Transcribe heard.</>
            : "Proofread: nothing needed correcting."}</JobState>
          <div className="proofread-actions">
            {n > 0 && action("Revert all", "revertProofread")}
            {action("Proofread again", "proofread")}
          </div>
        </>
      ) : status === "FAILED" ? (
        <>
          <Alert variant="error">Proofreading failed{track.proofreadError ? `: ${track.proofreadError}` : "."}</Alert>
          <div className="proofread-actions">{action("Try again", "proofread")}</div>
        </>
      ) : (
        <>
          <JobState tone="fixed" icon={<PenIcon />}>Fix misheard names and terms using the whole recording.</JobState>
          <div className="proofread-actions">{action("Proofread", "proofread")}</div>
        </>
      )}
      {error && <Alert variant="error">{error}</Alert>}
    </div>
  );
}

function TranscriptSkeleton() {
  return (
    <div className="transcript" aria-hidden="true">
      {[92, 100, 76, 0, 88, 64].map((width, i) => (
        width ? <Skeleton key={i} className="my-4" width={`${width}%`} height="1rem" /> : <div key={i} className="h-6" />
      ))}
    </div>
  );
}
