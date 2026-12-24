// Renders words as flowing paragraphs, highlights the active word, reports word clicks and lets
// the user select words to delete or restore.
//
// Every word is a <span data-i={index}>, where index is its position in the transcript's word
// array; clicks are handled once on the container. Selection uses the browser's own text selection
// (drag, shift-click, double-click, shift+arrows), snapped to whole words when the gesture ends and
// mapped to word indices through data-i. Paragraphs are memoized and only receive the active index
// when it falls inside them, so playback re-renders one or two paragraphs per word, not the whole
// transcript.
//
// Words proofreading corrected are marked; hovering or focusing one shows what Transcribe heard,
// with Revert. When the words are replaced (proofreading finished, a revert) a selection is carried
// over to the new words by time, since merges change indices.
//
// Pauses of PAUSE_MIN or more and added pauses are buttons between the words (data-pause / data-insert,
// no data-i, so they never count as words). Clicking one, or Enter on it, opens a small editor to set
// its length; Delete on a pause shortens it to PAUSE_SHORT and on an added pause removes it. Words
// that do not follow the linked post are highlighted as off-script.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Word } from "../api/types";
import { Button, Spinner } from "@readysetcloud/ui";
import { AlertIcon, RestoreIcon, ScissorsIcon } from "../components/icons";
import { INSERT_DEFAULT, INSERT_MAX, INSERT_MIN, PAUSE_KEEP_MIN, PAUSE_SHORT, findPauses, type EditState, type Pause } from "./cuts";
import { findWordIndex, formatTime, groupParagraphs, speakerLabels, type Paragraph } from "./timeline";

interface Props {
  words: readonly Word[];
  /** Index of the word being spoken, or -1. */
  activeIndex: number;
  /** Whether playback is running; the view only auto-scrolls while it is. */
  playing: boolean;
  /** Deleted words (struck through; clicking one offers to restore it), shortened and added pauses. */
  state: EditState;
  /** Words flagged as not following the linked post. */
  offScript: ReadonlySet<number>;
  onWordClick(index: number): void;
  /** Delete or restore words first..last (inclusive). */
  onEdit(action: "delete" | "restore", first: number, last: number): void;
  /** Keep `keep` seconds of the pause after word `after`; undefined restores it. */
  onPause(after: number, keep: number | undefined): void;
  /** Add (or change) silence before word `before`; undefined removes it. */
  onInsert(before: number, duration: number | undefined): void;
  /** Put back what Transcribe heard for a corrected word. */
  onRevert(index: number): Promise<void>;
  /** Rehearse recording words first..last (inclusive) again. Offered when given. */
  onRerecord?(first: number, last: number): void;
  /** Words a cut covers only part of (a timeline cut that splits them). */
  partly?: ReadonlySet<number>;
  /** Changes when the playhead was moved elsewhere (the timeline): the view scrolls to the active word. */
  reveal?: number;
  /** Words under a suggested edit that is still open. */
  suggested?: ReadonlySet<number>;
  /** The suggested edit selected in the side panel, as a word range (inclusive). */
  focus?: { first: number; last: number };
  /** One voice reading (a narration of a post): speakers are neither labeled nor used to break paragraphs. */
  solo?: boolean;
}

/** The open pause editor: which marker. */
interface Marker { kind: "pause" | "insert"; index: number }

/** The open "Transcribe heard" tip: which word, and where (relative to the transcript). */
interface Tip { index: number; top: number; left: number; state?: "reverting" | "failed" }

/** Keys that scroll the page; pressing one counts as the user taking over scrolling. */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"]);
const NO_WORDS: ReadonlySet<number> = new Set();

export function TranscriptView({ words, activeIndex, playing, state, offScript, onWordClick, onEdit, onPause, onInsert, onRevert, onRerecord, partly = NO_WORDS, reveal, suggested = NO_WORDS, focus, solo = false }: Props) {
  const deleted = state.deleted;
  const paragraphs = useMemo(() => groupParagraphs(words, { bySpeaker: !solo }), [words, solo]);
  const pauses = useMemo(() => new Map(findPauses(words).map((p) => [p.after, p])), [words]);
  const [editor, setEditor] = useState<Marker>();
  // New words may put another word at this index.
  useEffect(() => { setEditor(undefined); }, [words]);
  // "Speaker 1" on its own says nothing, so labels show only when there is more than one voice.
  const labels = useMemo(() => {
    const all = speakerLabels(words);
    return solo || all.size < 2 ? new Map<string, string>() : all;
  }, [words, solo]);
  const container = useRef<HTMLDivElement>(null);
  const { detached, follow, resume, settle } = useFollowScroll(container, activeIndex, playing);
  // Seeking from the timeline brings the transcript to the active word.
  const revealed = useRef(reveal);
  useEffect(() => {
    if (reveal === revealed.current) return;
    revealed.current = reveal;
    follow();
  }, [reveal]);
  const selection = useWordSelection(container);
  const tips = useCorrectionTips(container, words, onRevert);

  // New words: keep the same stretch of speech selected. The browser's selection still points at the
  // old spans, which may now hold other words.
  const previousWords = useRef(words);
  const selectedRange = useRef(selection.range);
  selectedRange.current = selection.range;
  useLayoutEffect(() => {
    const old = previousWords.current;
    previousWords.current = words;
    const range = selectedRange.current;
    const root = container.current;
    if (old === words || !range || !root || !old[range.first] || !old[range.last]) return;
    const first = Math.max(0, findWordIndex(words, old[range.first]!.start));
    const last = findWordIndex(words, old[range.last]!.start);
    if (last >= first) selectWords(root, first, last);
  }, [words]);

  const markerOf = (el: EventTarget | null): Marker | undefined => {
    const mark = el instanceof Element ? el.closest<HTMLElement>("[data-pause], [data-insert]") : null;
    if (!mark) return undefined;
    return mark.dataset.pause !== undefined ? { kind: "pause", index: Number(mark.dataset.pause) } : { kind: "insert", index: Number(mark.dataset.insert) };
  };
  const closeEditor = (refocus: boolean) => {
    const open = editor;
    setEditor(undefined);
    if (refocus && open) container.current?.querySelector<HTMLElement>(markerSelector(open))?.focus();
  };

  function handleClick(event: React.MouseEvent) {
    const marker = markerOf(event.target);
    if (marker) {
      setEditor((e) => (e?.kind === marker.kind && e.index === marker.index ? undefined : marker));
      return;
    }
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-i]");
    if (!target || !getSelection()?.isCollapsed) return; // a drag or shift-click selected words instead
    const i = Number(target.dataset.i);
    if (target.classList.contains("w") && deleted.has(i)) {
      // A deleted word doesn't play, so clicking it selects its run to offer Restore.
      let first = i;
      let last = i;
      while (deleted.has(first - 1)) first--;
      while (deleted.has(last + 1)) last++;
      selectWords(container.current!, first, last);
      return;
    }
    // A click plays from the word and picks it, so Delete (or the toolbar) cuts it without a
    // double-click. The word is under the pointer, so the page stays where it is.
    settle();
    onWordClick(i);
    selectWords(container.current!, i, i);
  }

  const edit = (action: "delete" | "restore") => {
    if (!selection.range) return;
    settle(); // the playhead may jump over the new cut: no scrolling in the middle of editing
    onEdit(action, selection.range.first, selection.range.last);
    getSelection()?.removeAllRanges();
  };
  const rerecord = () => {
    if (!selection.range) return;
    settle();
    onRerecord?.(selection.range.first, selection.range.last);
    getSelection()?.removeAllRanges();
  };
  /** Adds a pause after the selected words (if there is none yet) and opens its editor. */
  const addPause = () => {
    if (!selection.range) return;
    const before = selection.range.last + 1;
    if (!state.inserts.has(before)) onInsert(before, INSERT_DEFAULT);
    getSelection()?.removeAllRanges();
    setEditor({ kind: "insert", index: before });
  };

  // On a pause marker: Delete shortens the pause (or removes an added one); Escape closes its editor.
  function handleKeyDown(event: React.KeyboardEvent) {
    const marker = markerOf(event.target);
    if (!marker || !(event.target as HTMLElement).matches("[data-pause], [data-insert]")) return;
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      event.stopPropagation();
      if (marker.kind === "pause") onPause(marker.index, PAUSE_SHORT);
      else onInsert(marker.index, undefined);
    } else if (event.key === "Escape" && editor) {
      event.stopPropagation();
      closeEditor(true);
    }
  }

  // Delete or Backspace removes the selected words. Escape clears the selection.
  const editRef = useRef(edit);
  editRef.current = edit;
  const hasSelection = !!selection.range;
  useEffect(() => {
    if (!hasSelection) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return;
      if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); editRef.current("delete"); }
      else if (e.key === "Escape") getSelection()?.removeAllRanges();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hasSelection]);

  let kept = 0;
  let removed = 0;
  if (selection.range) {
    for (let i = selection.range.first; i <= selection.range.last; i++) {
      if (deleted.has(i)) removed++;
      else kept++;
    }
  }

  return (
    <div className="transcript" ref={container} onClick={handleClick} onKeyDown={handleKeyDown} onPointerDown={selection.onPointerDown}
      onPointerOver={tips.onPointerOver} onPointerOut={tips.onPointerOut} onFocus={tips.onFocus} onBlur={tips.onBlur}>
      {paragraphs.map((p, n) => (
        <ParagraphView key={p.first} paragraph={p} words={words} state={state} pauses={pauses} offScript={offScript} partly={partly} suggested={suggested}
          focusFirst={focus && focus.last >= p.first && focus.first < p.end ? focus.first : -1} focusLast={focus ? focus.last : -1}
          open={editor && editor.index >= p.first && editor.index <= p.end ? editor : undefined}
          label={p.speaker && p.speaker !== paragraphs[n - 1]?.speaker ? labels.get(p.speaker) : undefined}
          speakerIndex={p.speaker ? [...labels.keys()].indexOf(p.speaker) : -1}
          activeIndex={activeIndex >= p.first && activeIndex < p.end ? activeIndex : -1}
          tip={tips.tip && !selection.range && tips.tip.index >= p.first && tips.tip.index < p.end ? tips.tip : undefined}
          tipProps={tips.tipProps} />
      ))}
      {selection.range && selection.position && (
        <div className="selection-tools" role="toolbar" aria-label="Selected words"
          style={{ top: selection.position.top, left: selection.position.left }}
          onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); }} onClick={(e) => e.stopPropagation()}>
          {kept > 0 && (
            <button onClick={() => edit("delete")} title="Delete or Backspace">
              <ScissorsIcon size={14} /> Delete{kept > 1 ? ` ${kept} words` : ""}
            </button>
          )}
          {removed > 0 && (
            <button onClick={() => edit("restore")}>
              <RestoreIcon size={14} /> Restore
            </button>
          )}
          {selection.range.last + 1 < words.length && (
            <button onClick={addPause} title="Insert silence after the selected words">
              <PauseAddIcon /> Add pause
            </button>
          )}
          {onRerecord && kept > 0 && (
            <button onClick={rerecord} title="Hear the lead-in and count down to these words">
              <RecordIcon /> Re-record
            </button>
          )}
        </div>
      )}
      {editor && (
        <MarkerEditor key={`${editor.kind}${editor.index}`} marker={editor} root={container} words={words} state={state} pauses={pauses}
          onPause={onPause} onInsert={onInsert} close={closeEditor} />
      )}
      {detached && playing && (
        <Button variant="secondary" size="sm" className="follow-button" onClick={(e) => { e.stopPropagation(); follow(); }}>
          Follow playback
        </Button>
      )}
    </div>
  );
}

const ParagraphView = memo(function ParagraphView({ paragraph, words, state, pauses, offScript, partly, suggested, focusFirst, focusLast, open, label, speakerIndex, activeIndex, tip, tipProps }: {
  paragraph: Paragraph; words: readonly Word[]; state: EditState; pauses: ReadonlyMap<number, Pause>; offScript: ReadonlySet<number>; partly: ReadonlySet<number>;
  suggested: ReadonlySet<number>; focusFirst: number; focusLast: number;
  open?: Marker; label?: string; speakerIndex: number; activeIndex: number; tip?: Tip; tipProps: TipProps;
}) {
  const { deleted } = state;
  const spans = [];
  for (let i = paragraph.first; i < paragraph.end; i++) {
    const word = words[i]!;
    const cut = deleted.has(i);
    const fixed = word.original !== undefined;
    const off = !cut && offScript.has(i);
    // Off-script words and words under an open suggestion are both cut candidates, and look the same.
    const flagged = off || (!cut && suggested.has(i));
    const part = !cut && partly.has(i);
    const className = `w${i === activeIndex && !cut ? " active" : ""}${fixed ? " corrected" : ""}${cut ? " cut" : ""}${part ? " part-cut" : ""}${flagged ? " suggested" : ""}${focusFirst >= 0 && i >= focusFirst && i <= focusLast ? " focus" : ""}`;
    const title = cut ? "Deleted. Click to restore."
      : part ? "Partly cut on the timeline"
      : off ? "Not in the blog post"
      : flagged ? "Suggested cut" : undefined;
    spans.push(
      <span key={i} data-i={i} className={className} title={title} tabIndex={fixed ? 0 : undefined}
        aria-describedby={tip?.index === i ? "correction-tip" : undefined}>{word.text}</span>,
    );
    // Right after its word, so Tab goes from the word to its Revert button.
    if (tip?.index === i) spans.push(<CorrectionTip key="tip" tip={tip} original={word.original ?? ""} {...tipProps} />);
    spans.push(" ");
    const pause = pauses.get(i);
    if (pause) {
      spans.push(<PauseMark key={`p${i}`} pause={pause} keep={state.pauses.get(i)} removed={cut}
        open={open?.kind === "pause" && open.index === i} />, " ");
    }
    const added = state.inserts.get(i + 1);
    if (added !== undefined) {
      spans.push(<InsertMark key={`a${i + 1}`} before={i + 1} duration={added} dropped={cut && deleted.has(i + 1)}
        open={open?.kind === "insert" && open.index === i + 1} />, " ");
    }
  }
  return (
    <section className="para" data-speaker={speakerIndex >= 0 ? speakerIndex % 4 : undefined}>
      <header className="para-head">
        {label && <span className="speaker">{label}</span>}
        <span className="para-time" data-i={paragraph.first}>{formatTime(paragraph.start)}</span>
      </header>
      <p>{spans}</p>
    </section>
  );
});

/** 1.8 -> "1.8s", 0.25 -> "0.25s". */
export const seconds = (x: number) => `${Math.round(x * 100) / 100}s`;
const spoken = (x: number) => `${Math.round(x * 100) / 100} seconds`;
const markerSelector = (m: Marker) => (m.kind === "pause" ? `[data-pause="${m.index}"]` : `[data-insert="${m.index}"]`);

function PauseMark({ pause, keep, removed, open }: { pause: Pause; keep?: number; removed: boolean; open: boolean }) {
  const length = pause.end - pause.start;
  if (removed) {
    return <span className="pause-mark pause-removed" title="Cut with the deleted word before it">{seconds(length)}</span>;
  }
  const label = keep === undefined ? `Pause, ${spoken(length)}` : `Pause shortened from ${spoken(length)} to ${spoken(keep)}`;
  return (
    <button type="button" className={`pause-mark${keep !== undefined ? " pause-shortened" : ""}`} data-pause={pause.after}
      aria-label={label} aria-haspopup="dialog" aria-expanded={open}
      title={`${keep === undefined ? `Pause, ${seconds(length)}` : `Shortened from ${seconds(length)}`}. Delete shortens it to ${seconds(PAUSE_SHORT)}; click or Enter to set its length.`}>
      {keep === undefined ? seconds(length) : <><s aria-hidden="true">{seconds(length)}</s> {seconds(keep)}</>}
    </button>
  );
}

function InsertMark({ before, duration, dropped, open }: { before: number; duration: number; dropped: boolean; open: boolean }) {
  return (
    <button type="button" className={`pause-mark pause-added${dropped ? " pause-removed" : ""}`} data-insert={before}
      aria-label={`Added pause, ${spoken(duration)}${dropped ? ", inside deleted words so it does not play" : ""}`}
      aria-haspopup="dialog" aria-expanded={open}
      title={dropped ? "Inside deleted words, so it does not play" : "Added pause. Delete removes it; click or Enter to change it."}>
      +{seconds(duration)}
    </button>
  );
}

/** The small editor for one pause marker: set its length, shorten, restore or remove. */
function MarkerEditor({ marker, root, words, state, pauses, onPause, onInsert, close }: {
  marker: Marker; root: React.RefObject<HTMLElement | null>; words: readonly Word[]; state: EditState; pauses: ReadonlyMap<number, Pause>;
  onPause(after: number, keep: number | undefined): void; onInsert(before: number, duration: number | undefined): void;
  close(refocus: boolean): void;
}) {
  const ref = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number }>();
  const pause = marker.kind === "pause" ? pauses.get(marker.index) : undefined;
  const length = pause ? pause.end - pause.start : 0;
  const keep = marker.kind === "pause" ? state.pauses.get(marker.index) : undefined;
  const added = marker.kind === "insert" ? state.inserts.get(marker.index) : undefined;
  const current = marker.kind === "pause" ? keep ?? length : added ?? INSERT_DEFAULT;
  const min = marker.kind === "pause" ? PAUSE_KEEP_MIN : INSERT_MIN;
  const max = marker.kind === "pause" ? Math.floor(length * 10) / 10 : INSERT_MAX;
  const [value, setValue] = useState(String(Math.round(current * 100) / 100));
  const gone = marker.kind === "pause" ? !pause || state.deleted.has(marker.index) : added === undefined;

  // Placed under its marker; follows it if the text reflows.
  useLayoutEffect(() => {
    const el = root.current?.querySelector(markerSelector(marker));
    const box = root.current?.getBoundingClientRect();
    if (!el || !box) { setPosition(undefined); return; }
    const rect = el.getBoundingClientRect();
    const top = rect.bottom - box.top;
    const left = Math.min(Math.max(rect.left + rect.width / 2 - box.left, 150), box.width - 150);
    setPosition((p) => (p?.top === top && p.left === left ? p : { top, left }));
  });
  const shown = !!position;
  useEffect(() => { if (shown) { input.current?.focus(); input.current?.select(); } }, [shown]);
  // The marker went away (its words were deleted, an undo): close.
  useEffect(() => { if (gone) close(false); }, [gone]);
  // A press outside closes it.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (ref.current?.contains(target) || target?.closest?.(markerSelector(marker))) return;
      close(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, []);

  if (gone || !position) return null;
  const number = Number(value);
  const valid = value.trim() !== "" && Number.isFinite(number) && number >= min && number <= max;
  const apply = (amount: number | undefined) => {
    if (marker.kind === "pause") onPause(marker.index, amount === undefined || amount >= length - 0.0005 ? undefined : amount);
    else onInsert(marker.index, amount);
    close(true);
  };
  const title = marker.kind === "insert" ? "Added pause"
    : keep === undefined ? `Pause, ${seconds(length)}` : `Pause, shortened from ${seconds(length)}`;
  const next = words[marker.kind === "pause" ? marker.index + 1 : marker.index];

  return (
    <form ref={ref} className="pause-editor" role="dialog" aria-label={title} style={{ top: position.top, left: position.left }}
      onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); close(true); } }}
      onSubmit={(e) => { e.preventDefault(); if (valid) apply(number); }}>
      <span className="pause-editor-title">{title}{next ? <span className="pause-editor-where"> before <q>{next.text}</q></span> : null}</span>
      <label className="pause-editor-field">
        <span>{marker.kind === "pause" ? "Keep" : "Length"}</span>
        <input ref={input} type="number" inputMode="decimal" min={min} max={max} step={0.1} value={value}
          aria-invalid={!valid} onChange={(e) => setValue(e.target.value)} />
        <span aria-hidden="true">s</span>
      </label>
      <button type="submit" disabled={!valid}>Set</button>
      {marker.kind === "pause" && keep !== PAUSE_SHORT && length > PAUSE_SHORT && (
        <button type="button" onClick={() => apply(PAUSE_SHORT)}>Shorten to {seconds(PAUSE_SHORT)}</button>
      )}
      {marker.kind === "pause" && keep !== undefined && (
        <button type="button" onClick={() => apply(undefined)}><RestoreIcon size={14} /> Restore</button>
      )}
      {marker.kind === "insert" && (
        <button type="button" onClick={() => apply(undefined)}>Remove</button>
      )}
      {!valid && <span className="pause-editor-error" role="alert">{min} to {max} seconds</span>}
    </form>
  );
}

/** A record dot, for "Re-record". */
function RecordIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="3" fill="currentColor" />
    </svg>
  );
}

/** A pause symbol with a plus, for "Add pause". */
function PauseAddIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M6 5v14M11 5v14M17 9v8M13 13h8" />
    </svg>
  );
}

interface TipProps {
  revert(): void;
  /** Keeps the tip open while the pointer or focus is on it. */
  hold(): void;
  release(): void;
}

function CorrectionTip({ tip, original, revert, hold, release }: { tip: Tip; original: string } & TipProps) {
  return (
    <span id="correction-tip" className="correction-tip" role="group" aria-label="Correction" style={{ top: tip.top, left: tip.left }}
      onPointerEnter={hold} onPointerLeave={release} onFocus={hold} onBlur={release}
      onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); }} onClick={(e) => e.stopPropagation()}>
      {tip.state === "failed"
        ? <span className="correction-heard failed"><AlertIcon size={14} /> Couldn't revert.</span>
        : <span className="correction-heard">Transcribe heard <q>{original}</q></span>}
      <button onClick={revert} disabled={tip.state === "reverting"}>
        {tip.state === "reverting" ? <Spinner /> : <RestoreIcon size={14} />} {tip.state === "failed" ? "Retry" : "Revert"}
      </button>
    </span>
  );
}

const TIP_CLOSE_MS = 250;

/** Which corrected word's tip is open: on hover (with a short grace period to reach it) or focus. */
function useCorrectionTips(container: React.RefObject<HTMLElement | null>, words: readonly Word[], onRevert: (index: number) => Promise<void>) {
  const [tip, setTip] = useState<Tip>();
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const tipRef = useRef(tip);
  tipRef.current = tip;

  // New words may put another word at this index.
  useEffect(() => { setTip(undefined); }, [words]);
  useEffect(() => () => clearTimeout(closeTimer.current), []);

  const open = (el: HTMLElement) => {
    clearTimeout(closeTimer.current);
    const index = Number(el.dataset.i);
    if (tipRef.current?.index === index) return;
    const root = container.current;
    if (!root) return;
    const rect = el.getBoundingClientRect();
    const box = root.getBoundingClientRect();
    const left = Math.min(Math.max(rect.left + rect.width / 2 - box.left, 120), box.width - 120);
    setTip({ index, top: rect.top - box.top, left });
  };
  const hold = () => clearTimeout(closeTimer.current);
  const release = () => {
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => setTip((t) => (t?.state === "reverting" ? t : undefined)), TIP_CLOSE_MS);
  };
  const fixedWord = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>(".w.corrected") : null);

  const revert = () => {
    const current = tipRef.current;
    if (!current) return;
    setTip({ ...current, state: "reverting" });
    // On success the words are replaced, which closes the tip.
    onRevert(current.index).catch(() => setTip((t) => (t?.index === current.index ? { ...t, state: "failed" } : t)));
  };

  return {
    tip,
    tipProps: useMemo(() => ({ revert, hold, release }), [onRevert]),
    onPointerOver: (e: React.PointerEvent) => {
      if (e.buttons) return; // dragging a selection
      const el = fixedWord(e.target);
      if (el) open(el);
    },
    onPointerOut: (e: React.PointerEvent) => { if (fixedWord(e.target)) release(); },
    onFocus: (e: React.FocusEvent) => { const el = fixedWord(e.target); if (el && el === e.target) open(el); },
    onBlur: (e: React.FocusEvent) => {
      if (!fixedWord(e.target)) return;
      if (e.relatedTarget instanceof Element && e.relatedTarget.closest(".correction-tip")) return;
      release();
    },
  };
}

interface WordRange { first: number; last: number }

/**
 * Follows the browser's text selection inside the transcript as a range of word indices. While
 * the pointer is down nothing is reported as positioned (no toolbar mid-drag); when the gesture
 * ends the selection is snapped to whole words.
 */
function useWordSelection(container: React.RefObject<HTMLElement | null>) {
  const [range, setRange] = useState<WordRange>();
  const [position, setPosition] = useState<{ top: number; left: number }>();
  const dragging = useRef(false);

  useEffect(() => {
    const update = () => {
      const root = container.current;
      const next = root ? selectedWords(root) : undefined;
      setRange((r) => (r?.first === next?.first && r?.last === next?.last ? r : next));
      setPosition(root && next && !dragging.current ? toolbarPosition(root, next.first) : undefined);
    };
    const finish = () => {
      if (!dragging.current) return;
      dragging.current = false;
      const root = container.current;
      const words = root && selectedWords(root);
      if (words) selectWords(root, words.first, words.last);
      update();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== "Shift") return;
      dragging.current = true; // shift+arrows extend by character; snap once Shift is released
      finish();
    };
    document.addEventListener("selectionchange", update);
    document.addEventListener("pointerup", finish);
    document.addEventListener("pointercancel", finish);
    document.addEventListener("keyup", onKeyUp);
    window.addEventListener("resize", update);
    return () => {
      document.removeEventListener("selectionchange", update);
      document.removeEventListener("pointerup", finish);
      document.removeEventListener("pointercancel", finish);
      document.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("resize", update);
    };
  }, [container]);

  const onPointerDown = (e: React.PointerEvent) => { if (e.button === 0) dragging.current = true; };
  return { range, position, onPointerDown };
}

/** The words covered by the current selection, if it lies inside root and covers at least one word. */
function selectedWords(root: HTMLElement): WordRange | undefined {
  const selection = getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return undefined;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return undefined;
  const spans = root.querySelectorAll<HTMLElement>(".w");
  const first = boundaryWord(spans, range.startContainer, range.startOffset, "start");
  const last = boundaryWord(spans, range.endContainer, range.endOffset, "end");
  return first <= last ? { first, last } : undefined;
}

/**
 * The first word at or after a selection's start, or the last word before its end. A boundary at
 * the very end of a word's text (start) or the very beginning (end) doesn't count that word.
 */
function boundaryWord(spans: NodeListOf<HTMLElement>, node: Node, offset: number, side: "start" | "end"): number {
  const word = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(".w");
  if (word) {
    const i = Number(word.dataset.i);
    const length = node instanceof Text ? node.length : node.childNodes.length;
    if (side === "start") return offset >= length ? i + 1 : i;
    return offset === 0 ? i - 1 : i;
  }
  // Between words (spaces, paragraph headers): binary search for the nearest word on that side.
  const point = document.createRange();
  point.setStart(node, offset);
  let low = 0;
  let high = spans.length; // first span that starts at or after the point
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (point.comparePoint(spans[mid]!, 0) < 0) low = mid + 1;
    else high = mid;
  }
  const at = side === "start" ? low : low - 1;
  return at >= 0 && at < spans.length ? Number(spans[at]!.dataset.i) : side === "start" ? Infinity : -Infinity;
}

/** Selects words first..last exactly. */
function selectWords(root: HTMLElement, first: number, last: number) {
  const from = root.querySelector(`.w[data-i="${first}"]`)?.firstChild;
  const to = root.querySelector(`.w[data-i="${last}"]`)?.firstChild;
  const selection = getSelection();
  if (!from || !(to instanceof Text) || !selection) return;
  const current = selection.rangeCount ? selection.getRangeAt(0) : undefined;
  if (current && current.startContainer === from && current.startOffset === 0 && current.endContainer === to && current.endOffset === to.length) return;
  selection.setBaseAndExtent(from, 0, to, to.length);
}

/** Where the floating toolbar goes: centered above the first selected word, within the transcript. */
function toolbarPosition(root: HTMLElement, first: number): { top: number; left: number } | undefined {
  const rect = root.querySelector(`.w[data-i="${first}"]`)?.getBoundingClientRect();
  if (!rect) return undefined;
  const box = root.getBoundingClientRect();
  const left = Math.min(Math.max(rect.left + rect.width / 2 - box.left, 80), box.width - 80);
  return { top: rect.top - box.top, left };
}

/**
 * Keeps the active word in view while playing. If the user scrolls the page themselves, following
 * stops until they click a word, press "Follow playback" or scroll the active word back into view.
 */
function useFollowScroll(container: React.RefObject<HTMLElement | null>, activeIndex: number, playing: boolean) {
  const [detached, setDetached] = useState(false);
  const userScrolled = useRef(false);
  // After a click or an edit in the transcript the page holds still: following only scrolls again
  // once the active word has actually left the view.
  const settled = useRef(false);

  useEffect(() => {
    // Scrolling or keys in the docked player and timeline do not move the page.
    const onUser = (e: Event) => {
      if (e.target instanceof Element && e.target.closest(".bottom-dock")) return;
      userScrolled.current = true;
    };
    const onKey = (e: KeyboardEvent) => { if (SCROLL_KEYS.has(e.key)) onUser(e); };
    window.addEventListener("wheel", onUser, { passive: true });
    window.addEventListener("touchmove", onUser, { passive: true });
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("wheel", onUser);
      window.removeEventListener("touchmove", onUser);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const scrollTo = (index: number, force: boolean) => {
    const el = container.current?.querySelector<HTMLElement>(`.w[data-i="${index}"]`);
    if (!el) return;
    const rect = el.getBoundingClientRect();
    // The nav scrolls away; the edit bar sticks to the top of the window.
    const top = Math.max(0, document.querySelector(".edit-bar")?.getBoundingClientRect().bottom ?? 0);
    // The player and the timeline (when open) are docked at the bottom.
    const bottom = document.querySelector(".bottom-dock")?.getBoundingClientRect().top ?? window.innerHeight;
    const visible = rect.top >= top && rect.bottom <= bottom;
    if (userScrolled.current && !force) {
      // The user took over. Hand control back once they scroll the active word into view.
      if (visible) { userScrolled.current = false; setDetached(false); } else setDetached(true);
      return;
    }
    const band = bottom - top;
    if (settled.current && !force) {
      if (visible) return;
      settled.current = false;
    }
    const comfortable = rect.top >= top + band * 0.15 && rect.bottom <= bottom - band * 0.3;
    if (!comfortable || force) {
      window.scrollTo({ top: window.scrollY + rect.top - (top + band * 0.35), behavior: "smooth" });
    }
  };

  useEffect(() => {
    if (playing && activeIndex >= 0) scrollTo(activeIndex, false);
  }, [activeIndex, playing]);

  /** Start following again from wherever the view is now. */
  const resume = () => {
    userScrolled.current = false;
    setDetached(false);
  };
  /** Start following again and bring the active word into view. */
  const follow = () => {
    resume();
    if (activeIndex >= 0) scrollTo(activeIndex, true);
  };
  /** Follow playback, but leave the page where it is while the active word is still in view. */
  const settle = () => { resume(); settled.current = true; };
  return { detached, follow, resume, settle };
}
