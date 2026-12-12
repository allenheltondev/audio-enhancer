// Pure timeline geometry: time <-> pixels, zoom, ruler ticks and which word labels fit. No React, no
// DOM. Unit tested in geometry.test.ts.
//
// The timeline is laid out in ORIGINAL time (cuts stay visible, shaded, so their edges can be moved).
// A view is the horizontal scroll offset in pixels, the visible width and the zoom in pixels per second.
import type { Word } from "../api/types";

/** The closest zoom (pixels per second): about 2.5 ms per pixel. */
export const MAX_ZOOM = 400;
/** The zoom a timeline opens at, unless the whole recording fits in less. */
export const DEFAULT_ZOOM = 40;
/** Below this zoom word labels are hidden: they would be a few pixels apart. */
export const MIN_LABEL_ZOOM = 4;

export interface View {
  /** Scroll offset (px from time 0). */
  left: number;
  /** Visible width (px). */
  width: number;
  /** Pixels per second. */
  zoom: number;
}

export const timeToX = (time: number, zoom: number) => time * zoom;
export const xToTime = (x: number, zoom: number) => x / zoom;

/** The zoom that shows the whole recording in `width` pixels. */
export function fitZoom(width: number, duration: number): number {
  return width > 0 && duration > 0 ? Math.min(MAX_ZOOM, width / duration) : DEFAULT_ZOOM;
}

/** `zoom` kept between "the whole recording fits" and MAX_ZOOM. */
export function clampZoom(zoom: number, width: number, duration: number): number {
  return Math.min(MAX_ZOOM, Math.max(fitZoom(width, duration), zoom));
}

/** The visible time range of a view. */
export function visibleRange(view: View): { start: number; end: number } {
  return { start: xToTime(view.left, view.zoom), end: xToTime(view.left + view.width, view.zoom) };
}

/**
 * Zooms to `zoom`, keeping the time under `anchor` (px from the view's left edge) where it is.
 * Returns the new scroll offset, never negative and never past the end of `duration`.
 */
export function zoomAt(view: View, zoom: number, anchor: number, duration: number): number {
  const time = xToTime(view.left + anchor, view.zoom);
  return clampLeft(timeToX(time, zoom) - anchor, view.width, zoom, duration);
}

/** A scroll offset kept inside the content. */
export function clampLeft(left: number, width: number, zoom: number, duration: number): number {
  return Math.max(0, Math.min(left, timeToX(duration, zoom) - width));
}

/**
 * The scroll offset that keeps `time` in view: unchanged when it already is (with `margin` px on
 * either side), otherwise placing it `lead` of the width from the left edge.
 */
export function followLeft(view: View, time: number, duration: number, margin = 24, lead = 0.15): number {
  const x = timeToX(time, view.zoom);
  if (x >= view.left + margin && x <= view.left + view.width - margin) return view.left;
  return clampLeft(x - view.width * lead, view.width, view.zoom, duration);
}

const STEPS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];

/** The ruler's tick spacing (seconds): the smallest step at least `minPx` apart at this zoom. */
export function rulerStep(zoom: number, minPx = 72): number {
  return STEPS.find((step) => step * zoom >= minPx) ?? STEPS[STEPS.length - 1]!;
}

/** Ticks (seconds) for the visible range, one step beyond either edge so labels slide in. */
export function rulerTicks(start: number, end: number, zoom: number, minPx = 72): { step: number; ticks: number[] } {
  const step = rulerStep(zoom, minPx);
  const ticks: number[] = [];
  const first = Math.max(0, Math.floor(start / step) - 1);
  for (let k = first; k * step <= end + step && ticks.length < 1000; k++) ticks.push(Math.round(k * step * 1000) / 1000);
  return { step, ticks };
}

/** A ruler label: 75 -> "1:15", 75.5 at a sub-second step -> "1:15.5", 0.25 at a 0.05 s step -> "0:00.25". */
export function rulerLabel(time: number, step: number): string {
  const decimals = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
  const whole = Math.floor(time + 1e-6);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const fraction = decimals ? (time - whole).toFixed(decimals).slice(1) : "";
  const clock = `${String(s).padStart(2, "0")}${fraction}`;
  return h ? `${h}:${String(m).padStart(2, "0")}:${clock}` : `${m}:${clock}`;
}

/** 62.345 -> "1:02.345": a time with milliseconds, for cut edges. */
export function preciseTime(time: number): string {
  const total = Math.max(0, Math.round(time * 1000));
  const m = Math.floor(total / 60000);
  const s = ((total % 60000) / 1000).toFixed(3).padStart(6, "0");
  return `${m}:${s}`;
}

export interface WordLabel {
  index: number;
  /** Content x of the word's start (px). */
  left: number;
  /** Room the label may take (px): the word's length or its text, cut short at the next label. */
  width: number;
}

/**
 * The word labels to draw for the visible time range: only words in view, and where they are too
 * dense, a word is skipped when its label would overlap the one before (so a few hundred at most,
 * whatever the recording's length). `textWidth` measures a label's text in px.
 */
export function visibleWordLabels(words: readonly Word[], start: number, end: number, zoom: number,
  textWidth: (text: string) => number, gap = 6): WordLabel[] {
  if (zoom < MIN_LABEL_ZOOM || !words.length) return [];
  const labels: WordLabel[] = [];
  let right = -Infinity;
  for (let i = Math.max(0, firstEndingAfter(words, start)); i < words.length; i++) {
    const word = words[i]!;
    if (word.start > end) break;
    const left = timeToX(word.start, zoom);
    if (left < right + gap) continue;
    const text = textWidth(word.text);
    labels.push({ index: i, left, width: Math.max(text, timeToX(word.end - word.start, zoom)) });
    right = left + text;
  }
  for (let k = 0; k + 1 < labels.length; k++) {
    const label = labels[k]!;
    label.width = Math.min(label.width, labels[k + 1]!.left - label.left - 2);
  }
  return labels;
}

/** The first word that ends after `time` (words.length if none). Word ends are sorted. */
function firstEndingAfter(words: readonly Word[], time: number): number {
  let low = 0;
  let high = words.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (words[mid]!.end <= time) low = mid + 1; else high = mid;
  }
  return low;
}
