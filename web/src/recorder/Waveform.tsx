// The recorder's waveform: one bar per batch of audio (about eleven a second), drawn on a canvas.
// While recording it scrolls, newest at the right; the bars before a take starts are the live
// microphone, so the console visibly reacts to a voice before anything is recorded. After the take
// it shows the whole thing, with a playhead that can be clicked or dragged.
import { useEffect, useImperativeHandle, useRef, forwardRef } from "react";
import { meterPosition } from "./wav";

export interface WaveformHandle {
  /** Adds a batch's peak. `kept` bars are the take; the others only show that the mic is live. */
  push(peak: number, kept: boolean): void;
  /** Forgets everything drawn (a new take). */
  clear(): void;
}

interface Props {
  mode: "monitor" | "recording" | "paused" | "review";
  /** In review: how far playback is, 0 to 1, and a way to move it. */
  progress?: number;
  onSeek?(fraction: number): void;
}

const BAR = 3;
const GAP = 2;
/** How many live bars stay on screen before a take starts. */
const MONITOR_BARS = 400;

export const Waveform = forwardRef<WaveformHandle, Props>(function Waveform({ mode, progress = 0, onSeek }, ref) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const take = useRef<number[]>([]);
  const monitor = useRef<number[]>([]);
  const dirty = useRef(true);
  const view = useRef({ mode, progress });
  view.current = { mode, progress };
  dirty.current = true;

  useImperativeHandle(ref, () => ({
    push(peak, kept) {
      if (kept) take.current.push(peak);
      else if (take.current.length === 0) {
        monitor.current.push(peak);
        if (monitor.current.length > MONITOR_BARS) monitor.current.shift();
      }
      dirty.current = true;
    },
    clear() { take.current = []; monitor.current = []; dirty.current = true; },
  }), []);

  useEffect(() => {
    const el = canvas.current!;
    const resize = new ResizeObserver(() => { dirty.current = true; });
    resize.observe(el);
    let frame = 0;
    const draw = () => {
      frame = requestAnimationFrame(draw);
      if (!dirty.current) return;
      dirty.current = false;
      const ratio = window.devicePixelRatio || 1;
      const width = el.clientWidth;
      const height = el.clientHeight;
      if (el.width !== Math.round(width * ratio) || el.height !== Math.round(height * ratio)) {
        el.width = Math.round(width * ratio);
        el.height = Math.round(height * ratio);
      }
      const g = el.getContext("2d")!;
      g.setTransform(ratio, 0, 0, ratio, 0, 0);
      g.clearRect(0, 0, width, height);
      const style = getComputedStyle(el);
      const color = (name: string) => style.getPropertyValue(name).trim();
      const mid = height / 2;
      const slots = Math.max(1, Math.floor(width / (BAR + GAP)));
      const bar = (x: number, peak: number) => {
        // The same 60 dB scale as the meter, so quiet speech is still visible.
        const h = Math.max(2, meterPosition(peak) * (height - 4));
        g.beginPath();
        g.roundRect(x, mid - h / 2, BAR, h, BAR / 2);
        g.fill();
      };
      const { mode: now, progress: at } = view.current;

      // A center line, so an empty console still reads as a waveform waiting to happen.
      g.fillStyle = color("--wave-line");
      g.fillRect(0, mid - 0.5, width, 1);

      if (now === "review") {
        // The whole take, squeezed to the width: each slot shows the loudest batch that falls in it.
        const peaks = take.current;
        const played = Math.round(at * slots);
        for (let s = 0; s < slots; s++) {
          const from = Math.floor((s * peaks.length) / slots);
          const to = Math.max(from + 1, Math.floor(((s + 1) * peaks.length) / slots));
          let peak = 0;
          for (let k = from; k < to && k < peaks.length; k++) peak = Math.max(peak, peaks[k]!);
          g.fillStyle = color(s < played ? "--wave-played" : "--wave-take");
          bar(s * (BAR + GAP), peak);
        }
        g.fillStyle = color("--wave-head");
        g.fillRect(Math.min(width - 2, at * width), 0, 2, height);
        return;
      }

      const live = take.current.length > 0 ? take.current : monitor.current;
      const isTake = take.current.length > 0;
      const shown = live.slice(-slots);
      // Bars fill from the left until the strip is full, then scroll.
      g.fillStyle = color(!isTake ? "--wave-idle" : now === "paused" ? "--wave-paused" : "--wave-take");
      shown.forEach((peak, n) => bar(n * (BAR + GAP), peak));
      if (isTake) {
        g.fillStyle = color(now === "recording" ? "--wave-head" : "--wave-paused");
        g.fillRect(Math.min(width - 2, shown.length * (BAR + GAP)), 0, 2, height);
      }
    };
    frame = requestAnimationFrame(draw);
    return () => { cancelAnimationFrame(frame); resize.disconnect(); };
  }, []);

  const seek = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (mode !== "review" || !onSeek) return;
    const box = event.currentTarget.getBoundingClientRect();
    onSeek(Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)));
  };

  return (
    <canvas ref={canvas} className={`wave${mode === "review" ? " wave-review" : ""}`} role="img"
      aria-label={mode === "review" ? "Waveform of the take" : "Live waveform"}
      onPointerDown={(e) => { if (mode === "review") { e.currentTarget.setPointerCapture(e.pointerId); seek(e); } }}
      onPointerMove={(e) => { if (e.buttons === 1) seek(e); }} />
  );
});
