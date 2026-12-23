// The timeline docked above the player: a waveform of the original audio with the edits on it.
//
// Time runs left to right in ORIGINAL time, so cuts stay visible (shaded) and their edges can be
// moved. The content is a native horizontal scroller as wide as the recording at the current zoom;
// only what is in view is drawn: the waveform on one canvas the width of the view (sticky inside the
// scroller), and DOM nodes for the ruler ticks, cut regions, added pauses and word labels in view.
//
// Pointer: click seeks (or selects the cut under the pointer), drag selects any range (a cough, a
// breath, half a word), dragging a cut's edge moves it (previewed while dragging, one undo step on
// release). Keyboard: the waveform is a slider for the playhead (arrows move it, I and O set the
// selection's start and end, Delete cuts the selection); cut regions are focusable (Delete restores),
// and a selected cut's edges are sliders (arrows nudge 10 ms, Shift 100 ms). Ctrl/Cmd + wheel zooms.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, Spinner } from "@readysetcloud/ui";
import type { Cut, Word } from "../api/types";
import type { SourceKey } from "../player/usePlayer";
import { FitIcon, MicIcon, RestoreIcon, ScissorsIcon, ZoomInIcon, ZoomOutIcon } from "../components/icons";
import { INSERT_MAX, INSERT_MIN, MIN_CUT, addCut, removeCut, setCutRange, type CutInfo, type EditState } from "../transcript/cuts";
import { formatTime } from "../transcript/timeline";
import type { Change } from "../transcript/useEdits";
import {
  DEFAULT_ZOOM, MAX_ZOOM, clampLeft, clampZoom, fitZoom, followLeft, preciseTime, rulerLabel, rulerTicks, timeToX, visibleRange,
  visibleWordLabels, xToTime, zoomAt, type View,
} from "./geometry";
import { peaksKey, usePeaks } from "./usePeaks";
import { drawWaveform } from "./waveform";

const RULER_H = 18;
const WAVE_H = 76;
const WORDS_H = 24;
const CONTENT_H = RULER_H + WAVE_H + WORDS_H;
/** Pointer travel (px) before a press becomes a drag. */
const DRAG_PX = 4;
/** After the user scrolls the timeline, playback does not pull it back for this long. */
const USER_SCROLL_MS = 1500;
const LABEL_FONT = "500 11px system-ui, sans-serif";

interface Props {
  trackId: string;
  url: string | undefined;
  source: SourceKey | undefined;
  time: number;
  duration: number;
  playing: boolean;
  words: readonly Word[] | undefined;
  activeIndex: number;
  /** Whether edits can be made (a transcript is loaded). */
  editable: boolean;
  /** The editing state (canonical) and what the transcript shows as deleted. */
  state: EditState;
  deleted: ReadonlySet<number>;
  partly: ReadonlySet<number>;
  /** The saved cuts with what made each. */
  infos: readonly CutInfo[];
  change(fn: Change): boolean;
  setInsert(before: number, duration: number | undefined): boolean;
  /** Rehearse re-recording the selected range (seconds of the original audio). */
  onRehearse?(range: { start: number; end: number }): void;
  /** Moves the playhead and brings the transcript to it. */
  seek(time: number): void;
}

type Selected = { kind: "range"; start: number; end: number } | { kind: "cut"; start: number; end: number } | { kind: "insert"; before: number };

type Drag =
  | { kind: "select"; pointer: number; from: number; x: number; moved: boolean }
  | { kind: "edge"; pointer: number; cut: CutInfo; edge: "start" | "end"; range: Cut };

export function Timeline(props: Props) {
  const { trackId, url, source, time, duration, playing, words, activeIndex, editable, state, deleted, partly, infos, change, setInsert, onRehearse, seek } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);
  const [left, setLeft] = useState(0);
  const [zoomChoice, setZoomChoice] = useState<number>();
  const zoom = clampZoom(zoomChoice ?? DEFAULT_ZOOM, width, duration);
  const view: View = useMemo(() => ({ left, width, zoom }), [left, width, zoom]);
  const viewRef = useRef(view);
  viewRef.current = view;
  const timeRef = useRef(time);
  timeRef.current = time;
  const contentWidth = Math.max(width, Math.ceil(timeToX(duration, zoom)));
  const [selected, setSelected] = useState<Selected>();
  const [drag, setDrag] = useState<Drag>();
  const dragRef = useRef<Drag>(undefined);
  const userScrollAt = useRef(0);
  const programmatic = useRef(false);
  const peaks = usePeaks(url && source ? peaksKey(trackId, source, url) : undefined, url);
  const cuts = useMemo(() => infos.map(({ start, end }) => ({ start, end })), [infos]);

  // ---- View: size, scroll, zoom ----
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const scrollTo = useCallback((next: number) => {
    const el = scroller.current;
    if (!el || Math.abs(el.scrollLeft - next) < 0.5) return;
    programmatic.current = true;
    el.scrollLeft = next;
    setLeft(el.scrollLeft);
  }, []);

  /** A scroll offset to apply once the content has its new width (after a zoom). */
  const pendingLeft = useRef<number>(undefined);
  useLayoutEffect(() => {
    if (pendingLeft.current === undefined) return;
    scrollTo(pendingLeft.current);
    pendingLeft.current = undefined;
  });

  const zoomTo = useCallback((next: number, anchor?: number) => {
    const v = viewRef.current;
    const z = clampZoom(next, v.width, duration);
    if (z === v.zoom) return;
    const at = anchor ?? Math.min(Math.max(timeToX(timeRef.current, v.zoom) - v.left, 0), v.width);
    pendingLeft.current = zoomAt(v, z, at, duration);
    setZoomChoice(z);
  }, [duration]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onScroll = () => {
      if (!programmatic.current) userScrollAt.current = Date.now();
      programmatic.current = false;
      setLeft(el.scrollLeft);
    };
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        zoomTo(viewRef.current.zoom * Math.exp(-e.deltaY * 0.002), e.clientX - el.getBoundingClientRect().left);
        return;
      }
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        // A mouse wheel scrolls the timeline sideways; it sits in a fixed dock, so there is nothing to scroll down to.
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
      userScrollAt.current = Date.now();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
    };
  }, [zoomTo]);

  // Keep the playhead in view: while playing (unless the user just scrolled), and after a seek.
  const followed = useRef(-1);
  useEffect(() => {
    if (!width || !duration) return;
    const seeked = !playing && Math.abs(time - followed.current) > 1e-3;
    followed.current = time;
    if (playing && Date.now() - userScrollAt.current < USER_SCROLL_MS) return;
    if (playing || seeked) scrollTo(followLeft(viewRef.current, time, duration));
  }, [time, playing, width, duration, zoom, scrollTo]);

  // ---- Drawing ----
  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx || !width) return;
    const ratio = window.devicePixelRatio || 1;
    if (el.width !== Math.round(width * ratio)) el.width = Math.round(width * ratio);
    if (el.height !== Math.round(WAVE_H * ratio)) el.height = Math.round(WAVE_H * ratio);
    if (peaks?.status !== "ready") {
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, width, WAVE_H);
      return;
    }
    const style = getComputedStyle(el);
    drawWaveform(ctx, peaks.levels, {
      left, zoom, width, height: WAVE_H, ratio, cuts, duration: duration || Infinity,
      color: style.getPropertyValue("--wave").trim() || "#2563eb", cutColor: style.getPropertyValue("--wave-cut").trim() || "#94a3b8",
    });
  }, [peaks, left, zoom, width, cuts, duration]);

  // ---- What is in view ----
  const range = visibleRange(view);
  const margin = (range.end - range.start) * 0.5;
  const from = range.start - margin;
  const to = range.end + margin;
  const measure = useMemo(() => {
    const ctx = document.createElement("canvas").getContext("2d");
    const cache = new Map<string, number>();
    return (text: string) => {
      let w = cache.get(text);
      if (w === undefined) {
        if (ctx) ctx.font = LABEL_FONT;
        w = (ctx ? ctx.measureText(text).width : text.length * 6.5) + 8;
        cache.set(text, w);
      }
      return w;
    };
  }, []);
  const labels = useMemo(() => (words ? visibleWordLabels(words, from, to, zoom, measure) : []), [words, Math.floor(from), Math.ceil(to), zoom, measure]);
  const ticks = useMemo(() => rulerTicks(range.start, range.end, zoom), [Math.floor(range.start), Math.ceil(range.end), zoom]);

  // The selected cut: the saved cut overlapping the selection most (it may have merged with others).
  const selectedCut = useMemo(() => {
    if (selected?.kind !== "cut") return undefined;
    let best: CutInfo | undefined;
    let overlap = -Infinity;
    for (const info of infos) {
      const o = Math.min(info.end, selected.end) - Math.max(info.start, selected.start);
      if (o > overlap && o >= 0) { best = info; overlap = o; }
    }
    return best;
  }, [selected, infos]);
  const insertList = useMemo(() => (words ? [...state.inserts].filter(([j]) => words[j])
    .map(([before, length]) => ({ before, at: words[before]!.start, length, dropped: cuts.some((c) => words[before]!.start > c.start + 1e-3 && words[before]!.start < c.end - 1e-3) }))
    .sort((a, b) => a.at - b.at) : []), [state.inserts, words, cuts]);
  const selectedInsert = selected?.kind === "insert" ? insertList.find((i) => i.before === selected.before) : undefined;

  // A selection whose cut or insert went away (undo, restore) is cleared.
  useEffect(() => {
    if ((selected?.kind === "cut" && !selectedCut) || (selected?.kind === "insert" && !selectedInsert)) setSelected(undefined);
  }, [selected, selectedCut, selectedInsert]);

  // ---- Edits ----
  const clampRange = (start: number, end: number): Cut | undefined => {
    const a = Math.max(0, Math.min(start, end));
    const b = Math.min(duration || Infinity, Math.max(start, end));
    return b - a >= MIN_CUT ? { start: a, end: b } : undefined;
  };
  const cutSelection = () => {
    if (selected?.kind !== "range" || !editable) return;
    const r = clampRange(selected.start, selected.end);
    if (!r) return;
    change((s) => addCut(s, r));
    setSelected({ kind: "cut", ...r });
  };
  const restoreCut = (cut: CutInfo) => {
    change((s) => removeCut(words!, s, cut));
    setSelected(undefined);
  };
  const moveEdge = (cut: CutInfo, next: Cut) => {
    if (Math.abs(next.start - cut.start) < 1e-4 && Math.abs(next.end - cut.end) < 1e-4) return;
    change((s) => setCutRange(words!, s, cut, next));
    setSelected({ kind: "cut", ...next });
  };
  /** The range a cut's edge may move to: inside the audio, at least MIN_CUT long. */
  const edgeRange = (cut: Cut, edge: "start" | "end", t: number): Cut => {
    const end = duration || Infinity;
    return edge === "start"
      ? { start: Math.max(0, Math.min(t, cut.end - MIN_CUT)), end: cut.end }
      : { start: cut.start, end: Math.min(end, Math.max(t, cut.start + MIN_CUT)) };
  };

  // Delete cuts the selected range; Escape clears the selection. Not while text is selected in the
  // transcript (its own Delete handles that) or while typing.
  const cutRef = useRef(cutSelection);
  cutRef.current = cutSelection;
  const hasRange = selected?.kind === "range";
  useEffect(() => {
    if (!hasRange) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return;
      if (getSelection()?.isCollapsed === false) return;
      if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); cutRef.current(); }
      else if (e.key === "Escape") setSelected(undefined);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hasRange]);

  // ---- Pointer ----
  const contentX = (clientX: number) => {
    const el = scroller.current;
    return el ? clientX - el.getBoundingClientRect().left + el.scrollLeft : 0;
  };
  const timeAt = (clientX: number) => Math.max(0, Math.min(duration || Infinity, xToTime(contentX(clientX), viewRef.current.zoom)));

  const onWavePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    getSelection()?.removeAllRanges(); // a transcript selection would take the Delete key
    (e.currentTarget as HTMLElement).focus({ preventScroll: true, focusVisible: false } as FocusOptions);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const d: Drag = { kind: "select", pointer: e.pointerId, from: timeAt(e.clientX), x: e.clientX, moved: false };
    dragRef.current = d;
    setDrag(d);
  };
  const onEdgePointerDown = (e: React.PointerEvent, cut: CutInfo, edge: "start" | "end") => {
    if (e.button !== 0 || !editable) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setSelected({ kind: "cut", start: cut.start, end: cut.end });
    const d: Drag = { kind: "edge", pointer: e.pointerId, cut, edge, range: { start: cut.start, end: cut.end } };
    dragRef.current = d;
    setDrag(d);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d || d.pointer !== e.pointerId) return;
    // Near an edge of the view, scroll so a drag can reach past it.
    const box = scroller.current?.getBoundingClientRect();
    if (box && scroller.current) {
      if (e.clientX < box.left + 24) scroller.current.scrollLeft -= 12;
      else if (e.clientX > box.right - 24) scroller.current.scrollLeft += 12;
    }
    const t = timeAt(e.clientX);
    let next: Drag;
    if (d.kind === "select") {
      const moved = d.moved || Math.abs(e.clientX - d.x) > DRAG_PX;
      next = { ...d, moved };
      if (moved) setSelected({ kind: "range", start: Math.min(d.from, t), end: Math.max(d.from, t) });
    } else {
      next = { ...d, range: edgeRange(d.cut, d.edge, t) };
    }
    dragRef.current = next;
    setDrag(next);
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d || d.pointer !== e.pointerId) return;
    dragRef.current = undefined;
    setDrag(undefined);
    if (e.type === "pointercancel") return;
    if (d.kind === "edge") { moveEdge(d.cut, d.range); return; }
    if (d.moved) {
      const t = timeAt(e.clientX);
      const r = { start: Math.min(d.from, t), end: Math.max(d.from, t) };
      setSelected(r.end - r.start >= MIN_CUT ? { kind: "range", ...r } : undefined);
      return;
    }
    // A click: select the cut under the pointer, or seek.
    const hit = infos.find((c) => d.from >= c.start && d.from < c.end);
    if (hit && editable) setSelected({ kind: "cut", start: hit.start, end: hit.end });
    else { setSelected(undefined); seek(d.from); }
  };
  const pointerHandlers = { onPointerMove, onPointerUp, onPointerCancel: onPointerUp };

  // ---- Keyboard ----
  const onWaveKeyDown = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 1 : 0.1;
    const key = e.key.toLowerCase();
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      seek(Math.max(0, Math.min(duration, time + (e.key === "ArrowLeft" ? -step : step))));
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      seek(e.key === "Home" ? 0 : duration);
    } else if ((key === "i" || key === "o") && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const other = selected?.kind === "range" ? (key === "i" ? selected.end : selected.start) : key === "i" ? Math.min(duration, time + 1) : Math.max(0, time - 1);
      setSelected({ kind: "range", start: Math.min(time, other), end: Math.max(time, other) });
    }
  };
  const onEdgeKeyDown = (e: React.KeyboardEvent, cut: CutInfo, edge: "start" | "end") => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const delta = (e.shiftKey ? 0.1 : 0.01) * (e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 1);
      moveEdge(cut, edgeRange(cut, edge, (edge === "start" ? cut.start : cut.end) + delta));
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      restoreCut(cut);
    } else if (e.key === "Escape") {
      setSelected(undefined);
    }
  };
  const onRegionKeyDown = (e: React.KeyboardEvent, cut: CutInfo) => {
    if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); if (editable) restoreCut(cut); }
    else if (e.key === "Enter") { e.preventDefault(); setSelected({ kind: "cut", start: cut.start, end: cut.end }); }
    else if (e.key === "Escape") setSelected(undefined);
  };

  // ---- Render ----
  const x = (t: number) => timeToX(t, zoom);
  const shownCuts = infos.filter((c) => (c.end >= from && c.start <= to) || c === selectedCut);
  const draggedCut = drag?.kind === "edge" ? drag : undefined;
  const handleCut = selectedCut && editable ? selectedCut : undefined;
  const handleRange = draggedCut && handleCut && draggedCut.cut.start === handleCut.start ? draggedCut.range : handleCut;
  const rangeSel = selected?.kind === "range" ? selected : undefined;

  return (
    <section className="tl-dock" id="timeline" role="region" aria-label="Timeline">
      <div className="tl-toolbar" role="toolbar" aria-label="Timeline tools">
        <div className="tl-selection" aria-live="polite">
          {rangeSel ? (
            <>
              <span className="tl-info">Selected {seconds(rangeSel.end - rangeSel.start)} <span className="tl-muted">{preciseTime(rangeSel.start)}–{preciseTime(rangeSel.end)}</span></span>
              <Button variant="ghost" size="sm" onClick={cutSelection} disabled={!editable} title="Delete or Backspace"><ScissorsIcon /> Cut</Button>
              {onRehearse && (
                <Button variant="ghost" size="sm" onClick={() => onRehearse({ start: rangeSel.start, end: rangeSel.end })}
                  title="Hear the lead-in, then punch in">
                  <MicIcon size={14} /> Re-record
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={() => setSelected(undefined)}>Clear</Button>
            </>
          ) : selectedCut ? (
            <>
              <span className="tl-info">{cutTitle(selectedCut, words)} <span className="tl-muted">{preciseTime(selectedCut.start)}–{preciseTime(selectedCut.end)} · {seconds(selectedCut.end - selectedCut.start)}</span></span>
              {editable && <Button variant="ghost" size="sm" onClick={() => restoreCut(selectedCut)} title="Put this audio back (Delete on the cut)"><RestoreIcon /> Restore</Button>}
              <span className="tl-hint">Drag its edges, or focus one and use the arrow keys (Shift: 100 ms).</span>
            </>
          ) : selectedInsert ? (
            <InsertEditor key={selectedInsert.before} length={selectedInsert.length} word={words?.[selectedInsert.before]?.text}
              set={(length) => setInsert(selectedInsert.before, length)} remove={() => { setInsert(selectedInsert.before, undefined); setSelected(undefined); }} />
          ) : (
            <span className="tl-hint">Click to jump, drag across the waveform to select audio to cut. {navigator.platform.includes("Mac") ? "⌘" : "Ctrl"}+scroll zooms.</span>
          )}
        </div>
        <div className="tl-zoom">
          {peaks?.status === "loading" && <span className="tl-note" role="status"><Spinner /> Drawing waveform…</span>}
          {peaks?.status === "failed" && <span className="tl-note tl-note-failed" role="status" title={`No waveform: ${peaks.reason}. Words and edits still work.`}>No waveform: {peaks.reason}</span>}
          <Button variant="ghost" size="sm" className="icon-button" aria-label="Zoom out" title="Zoom out" onClick={() => zoomTo(zoom / 2)} disabled={zoom <= fitZoom(width, duration) + 1e-9}><ZoomOutIcon /></Button>
          <Button variant="ghost" size="sm" className="icon-button" aria-label="Zoom in" title="Zoom in" onClick={() => zoomTo(zoom * 2)} disabled={zoom >= MAX_ZOOM}><ZoomInIcon /></Button>
          <Button variant="ghost" size="sm" className="icon-button" aria-label="Fit the whole recording" title="Fit the whole recording" onClick={() => zoomTo(fitZoom(width, duration), 0)}><FitIcon /></Button>
        </div>
      </div>
      <div className="tl-scroller" ref={scroller}>
        <div className="tl-content" style={{ width: contentWidth, height: CONTENT_H }} {...pointerHandlers}>
          <canvas ref={canvas} className="tl-canvas" style={{ width, height: WAVE_H, top: RULER_H }} aria-hidden="true" />
          <div className="tl-ruler" aria-hidden="true">
            {ticks.ticks.map((t) => (
              <span key={t} className="tl-tick" style={{ left: x(t) }}>{rulerLabel(t, ticks.step)}</span>
            ))}
          </div>
          {/* The waveform: seek, select, and keyboard control of the playhead. */}
          <div className="tl-hit" role="slider" tabIndex={0} aria-label="Waveform. Arrow keys move the playhead; I and O set the selection's start and end; Delete cuts the selection."
            aria-valuemin={0} aria-valuemax={Math.round(duration * 100) / 100} aria-valuenow={Math.round(time * 100) / 100} aria-valuetext={formatTime(time)}
            style={{ height: RULER_H + WAVE_H }} onPointerDown={onWavePointerDown} onKeyDown={onWaveKeyDown} />
          {shownCuts.map((cut) => {
            const isSelected = cut === selectedCut;
            const r = draggedCut && isSelected ? draggedCut.range : cut;
            return (
              <div key={`${cut.kind}${cut.start}`} className={`tl-cut tl-cut-${cut.kind}${isSelected ? " tl-cut-selected" : ""}`}
                style={{ left: x(r.start), width: Math.max(2, x(r.end) - x(r.start)), top: RULER_H, height: WAVE_H }}
                role="button" tabIndex={0} aria-pressed={isSelected} aria-label={`${cutTitle(cut, words)}, ${preciseTime(cut.start)} to ${preciseTime(cut.end)}. Delete restores it.`}
                onFocus={() => { if (!isSelected) setSelected({ kind: "cut", start: cut.start, end: cut.end }); }}
                onKeyDown={(e) => onRegionKeyDown(e, cut)}>
                {cut.kind === "pause" && x(cut.end) - x(cut.start) > 56 && words && (
                  <span className="tl-cut-label">{seconds(words[cut.after + 1]!.start - words[cut.after]!.end)} → {seconds(cut.keep)}</span>
                )}
              </div>
            );
          })}
          {rangeSel && (
            <div className="tl-range" aria-hidden="true" style={{ left: x(rangeSel.start), width: Math.max(1, x(rangeSel.end) - x(rangeSel.start)), top: RULER_H, height: WAVE_H }} />
          )}
          {handleCut && handleRange && (["start", "end"] as const).map((edge) => {
            const t = edge === "start" ? handleRange.start : handleRange.end;
            return (
              <div key={edge} className={`tl-edge tl-edge-${edge}`} style={{ left: x(t), top: RULER_H, height: WAVE_H }}
                role="slider" tabIndex={0} aria-label={`${edge === "start" ? "Start" : "End"} of the cut`}
                aria-valuemin={0} aria-valuemax={Math.round(duration * 1000) / 1000} aria-valuenow={Math.round(t * 1000) / 1000} aria-valuetext={preciseTime(t)}
                onPointerDown={(e) => onEdgePointerDown(e, handleCut, edge)} onKeyDown={(e) => onEdgeKeyDown(e, handleCut, edge)} />
            );
          })}
          {insertList.filter((i) => i.at >= from && i.at <= to).map((insert) => (
            <button key={insert.before} type="button" className={`tl-insert${insert.dropped ? " tl-insert-dropped" : ""}${selectedInsert?.before === insert.before ? " tl-insert-selected" : ""}`}
              style={{ left: x(insert.at), top: RULER_H }} aria-pressed={selectedInsert?.before === insert.before}
              aria-label={`Added pause, ${seconds(insert.length)}${insert.dropped ? ", inside a cut so it does not play" : ""}. Delete removes it.`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => setSelected({ kind: "insert", before: insert.before })}
              onKeyDown={(e) => {
                if ((e.key === "Delete" || e.key === "Backspace") && editable) { e.preventDefault(); setInsert(insert.before, undefined); setSelected(undefined); }
              }}>
              +{seconds(insert.length)}
            </button>
          ))}
          <div className="tl-words" style={{ top: RULER_H + WAVE_H, height: WORDS_H }}
            onClick={(e) => {
              const el = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
              if (el && words) seek(words[Number(el.dataset.i)]!.start);
            }}>
            {words && labels.map(({ index, left: lx, width: lw }) => (
              <span key={index} data-i={index} style={{ left: lx, maxWidth: Math.max(lw, 4) }}
                className={`tl-word${index === activeIndex ? " tl-word-active" : ""}${deleted.has(index) ? " tl-word-cut" : partly.has(index) ? " tl-word-partly" : ""}`}>
                {words[index]!.text}
              </span>
            ))}
          </div>
          <div className="tl-playhead" aria-hidden="true" style={{ left: x(time), height: CONTENT_H }} />
        </div>
      </div>
    </section>
  );
}

/** 1.8 -> "1.8s", 0.256 -> "0.26s". */
const seconds = (x: number) => `${Math.round(x * 100) / 100}s`;

function cutTitle(cut: CutInfo, words: readonly Word[] | undefined): string {
  if (cut.kind === "pause") return "Shortened pause";
  if (cut.kind === "words") {
    const n = cut.last - cut.first + 1;
    const text = words ? words.slice(cut.first, Math.min(cut.last + 1, cut.first + 4)).map((w) => w.text).join(" ") : "";
    return `Deleted ${n === 1 ? "word" : `${n} words`}${text ? ` “${text}${n > 4 ? "…" : ""}”` : ""}`;
  }
  return "Cut";
}

/** The selected added pause: set its length or remove it. The same bounds as the transcript's pause editor. */
function InsertEditor({ length, word, set, remove }: { length: number; word?: string; set(length: number): void; remove(): void }) {
  const [value, setValue] = useState(String(Math.round(length * 100) / 100));
  const number = Number(value);
  const valid = value.trim() !== "" && Number.isFinite(number) && number >= INSERT_MIN && number <= INSERT_MAX;
  return (
    <form className="tl-insert-editor" aria-label="Added pause" onSubmit={(e) => { e.preventDefault(); if (valid) set(number); }}>
      <span className="tl-info">Added pause{word ? <span className="tl-muted"> before “{word}”</span> : null}</span>
      <label className="tl-field">
        <span className="tl-muted">Length</span>
        <input type="number" inputMode="decimal" min={INSERT_MIN} max={INSERT_MAX} step={0.1} value={value} aria-invalid={!valid}
          onChange={(e) => setValue(e.target.value)} />
        <span aria-hidden="true">s</span>
      </label>
      <Button variant="ghost" size="sm" type="submit" disabled={!valid}>Set</Button>
      <Button variant="ghost" size="sm" type="button" onClick={remove}>Remove</Button>
    </form>
  );
}
