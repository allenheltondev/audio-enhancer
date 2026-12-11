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
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Word } from "../api/types";
import { Button, Spinner } from "@readysetcloud/ui";
import { AlertIcon, RestoreIcon, ScissorsIcon } from "../components/icons";
import { findWordIndex, formatTime, groupParagraphs, isLowConfidence, speakerLabels, type Paragraph } from "./timeline";

interface Props {
  words: readonly Word[];
  /** Index of the word being spoken, or -1. */
  activeIndex: number;
  /** Whether playback is running; the view only auto-scrolls while it is. */
  playing: boolean;
  /** Indices of deleted words: shown struck through, and clicking one offers to restore it. */
  deleted: ReadonlySet<number>;
  onWordClick(index: number): void;
  /** Delete or restore words first..last (inclusive). */
  onEdit(action: "delete" | "restore", first: number, last: number): void;
  /** Put back what Transcribe heard for a corrected word. */
  onRevert(index: number): Promise<void>;
}

/** The open "Transcribe heard" tip: which word, and where (relative to the transcript). */
interface Tip { index: number; top: number; left: number; state?: "reverting" | "failed" }

/** Keys that scroll the page; pressing one counts as the user taking over scrolling. */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"]);

export function TranscriptView({ words, activeIndex, playing, deleted, onWordClick, onEdit, onRevert }: Props) {
  const paragraphs = useMemo(() => groupParagraphs(words), [words]);
  const labels = useMemo(() => speakerLabels(words), [words]);
  const container = useRef<HTMLDivElement>(null);
  const { detached, follow, resume } = useFollowScroll(container, activeIndex, playing);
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

  function handleClick(event: React.MouseEvent) {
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
    resume();
    onWordClick(i);
  }

  const edit = (action: "delete" | "restore") => {
    if (!selection.range) return;
    onEdit(action, selection.range.first, selection.range.last);
    getSelection()?.removeAllRanges();
  };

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
    <div className="transcript" ref={container} onClick={handleClick} onPointerDown={selection.onPointerDown}
      onPointerOver={tips.onPointerOver} onPointerOut={tips.onPointerOut} onFocus={tips.onFocus} onBlur={tips.onBlur}>
      {paragraphs.map((p, n) => (
        <ParagraphView key={p.first} paragraph={p} words={words} deleted={deleted}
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
        </div>
      )}
      {detached && playing && (
        <Button variant="secondary" size="sm" className="follow-button" onClick={(e) => { e.stopPropagation(); follow(); }}>
          Follow playback
        </Button>
      )}
    </div>
  );
}

const ParagraphView = memo(function ParagraphView({ paragraph, words, deleted, label, speakerIndex, activeIndex, tip, tipProps }: {
  paragraph: Paragraph; words: readonly Word[]; deleted: ReadonlySet<number>; label?: string; speakerIndex: number; activeIndex: number;
  tip?: Tip; tipProps: TipProps;
}) {
  const spans = [];
  for (let i = paragraph.first; i < paragraph.end; i++) {
    const word = words[i]!;
    const cut = deleted.has(i);
    const fixed = word.original !== undefined;
    const className = `w${i === activeIndex && !cut ? " active" : ""}${fixed ? " corrected" : isLowConfidence(word) ? " unsure" : ""}${cut ? " cut" : ""}`;
    const title = cut ? "Deleted. Click to restore." : !fixed && isLowConfidence(word) ? "Low confidence" : undefined;
    spans.push(
      <span key={i} data-i={i} className={className} title={title} tabIndex={fixed ? 0 : undefined}
        aria-describedby={tip?.index === i ? "correction-tip" : undefined}>{word.text}</span>,
    );
    // Right after its word, so Tab goes from the word to its Revert button.
    if (tip?.index === i) spans.push(<CorrectionTip key="tip" tip={tip} original={word.original ?? ""} {...tipProps} />);
    spans.push(" ");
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

/** Where the floating toolbar goes: centred above the first selected word, within the transcript. */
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

  useEffect(() => {
    const onUser = () => { userScrolled.current = true; };
    const onKey = (e: KeyboardEvent) => { if (SCROLL_KEYS.has(e.key)) onUser(); };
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
    const bottom = document.querySelector(".player-bar")?.getBoundingClientRect().top ?? window.innerHeight;
    const visible = rect.top >= top && rect.bottom <= bottom;
    if (userScrolled.current && !force) {
      // The user took over. Hand control back once they scroll the active word into view.
      if (visible) { userScrolled.current = false; setDetached(false); } else setDetached(true);
      return;
    }
    const band = bottom - top;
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
  return { detached, follow, resume };
}
