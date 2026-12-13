// Pure transcript logic: no React, no DOM. Unit tested in timeline.test.ts.
import type { Word } from "../api/types";

/**
 * The index of the word being spoken at `time`: the last word that has started by then, so the
 * highlight stays on a word through the short gap after it. -1 before the first word.
 * Words must be sorted by start time. O(log n).
 */
export function findWordIndex(words: readonly Word[], time: number): number {
  let low = 0;
  let high = words.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (words[mid]!.start <= time) { found = mid; low = mid + 1; }
    else high = mid - 1;
  }
  return found;
}

/** A run of consecutive words, by index into the transcript's word array. */
export interface Paragraph {
  /** Index of the first word. */
  first: number;
  /** Index one past the last word. */
  end: number;
  speaker?: string;
  start: number;
}

export interface GroupOptions {
  /** A silence at least this long (seconds) starts a new paragraph. */
  pauseSeconds?: number;
  /** Whether a change of speaker starts a new paragraph. Off for a narration, which has one voice. */
  bySpeaker?: boolean;
}

/** Splits words into paragraphs wherever the speaker changes or there is a long pause. */
export function groupParagraphs(words: readonly Word[], { pauseSeconds = 1.0, bySpeaker = true }: GroupOptions = {}): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  let current: Paragraph | undefined;
  words.forEach((word, i) => {
    const previous = words[i - 1];
    const breaks = !current || !previous
      || (bySpeaker && (word.speaker ?? "") !== (previous.speaker ?? ""))
      || word.start - previous.end >= pauseSeconds;
    if (breaks) {
      current = { first: i, end: i + 1, speaker: word.speaker, start: word.start };
      paragraphs.push(current);
    } else {
      current!.end = i + 1;
    }
  });
  return paragraphs;
}

/** Stable "Speaker 1", "Speaker 2" labels in order of first appearance. */
export function speakerLabels(words: readonly Word[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const { speaker } of words) {
    if (speaker && !labels.has(speaker)) labels.set(speaker, `Speaker ${labels.size + 1}`);
  }
  return labels;
}

/** 75.4 -> "1:15", 3725 -> "1:02:05". */
export function formatTime(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

