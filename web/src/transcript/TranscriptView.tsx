// Renders words as flowing paragraphs, highlights the active word and reports word clicks.
//
// Every word is a <span data-i={index}>, where index is its position in the transcript's word
// array; clicks are handled once on the container. Selection and deletion can hang off the same
// data-i attribute. Paragraphs are memoized and only receive the active index when it falls
// inside them, so playback re-renders one or two paragraphs per word, not the whole transcript.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { Word } from "../api/types";
import { formatTime, groupParagraphs, isLowConfidence, speakerLabels, type Paragraph } from "./timeline";

interface Props {
  words: readonly Word[];
  /** Index of the word being spoken, or -1. */
  activeIndex: number;
  /** Whether playback is running; the view only auto-scrolls while it is. */
  playing: boolean;
  onWordClick(index: number): void;
}

/** Keys that scroll the page; pressing one counts as the user taking over scrolling. */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"]);

export function TranscriptView({ words, activeIndex, playing, onWordClick }: Props) {
  const paragraphs = useMemo(() => groupParagraphs(words), [words]);
  const labels = useMemo(() => speakerLabels(words), [words]);
  const container = useRef<HTMLDivElement>(null);
  const { detached, follow, resume } = useFollowScroll(container, activeIndex, playing);

  function handleClick(event: React.MouseEvent) {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-i]");
    if (!target) return;
    resume();
    onWordClick(Number(target.dataset.i));
  }

  return (
    <div className="transcript" ref={container} onClick={handleClick}>
      {paragraphs.map((p, n) => (
        <ParagraphView key={p.first} paragraph={p} words={words}
          label={p.speaker && p.speaker !== paragraphs[n - 1]?.speaker ? labels.get(p.speaker) : undefined}
          speakerIndex={p.speaker ? [...labels.keys()].indexOf(p.speaker) : -1}
          activeIndex={activeIndex >= p.first && activeIndex < p.end ? activeIndex : -1} />
      ))}
      {detached && playing && (
        <button className="follow-button" onClick={(e) => { e.stopPropagation(); follow(); }}>
          Follow playback
        </button>
      )}
    </div>
  );
}

const ParagraphView = memo(function ParagraphView({ paragraph, words, label, speakerIndex, activeIndex }: {
  paragraph: Paragraph; words: readonly Word[]; label?: string; speakerIndex: number; activeIndex: number;
}) {
  const spans = [];
  for (let i = paragraph.first; i < paragraph.end; i++) {
    const word = words[i]!;
    const className = `w${i === activeIndex ? " active" : ""}${isLowConfidence(word) ? " unsure" : ""}`;
    spans.push(
      <span key={i} data-i={i} className={className} title={isLowConfidence(word) ? "Low confidence" : undefined}>{word.text}</span>,
      " ",
    );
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
    const top = document.querySelector(".topbar")?.getBoundingClientRect().bottom ?? 0;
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
