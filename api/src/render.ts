// Renders an edited track: decode with ffmpeg to raw PCM on a pipe, drop the cut ranges in a stream,
// and encode from a pipe with a second ffmpeg. Memory stays flat however long the file or cut list is.
//
// Each join between two kept parts gets a short equal-power crossfade so there is no click. The fade
// is centered on the join: the part before fades out over its own audio running a few ms into the cut,
// while the part after fades in from a few ms before its start. So the output is exactly as long as
// a hard cut would make it (original length minus the cut ranges, to the sample), and the edited
// timeline that captions use stays exact.
//
// Added pauses (inserts) are a second stage on the cut output: a pause of the requested length goes
// in at the insert's place on the edited timeline, with the audio either side faded out and in over
// a few ms (inside the audio, so the length stays exact: original minus cuts plus inserts). An
// insert strictly inside a cut is dropped; one at a cut's edge goes at the join. The pause is digital
// silence, or with `roomTone` the recording's own background: its quietest half second, looped, and
// crossfaded with the audio either side so the pause does not sound like a dropout.
//
// Re-recorded passages come from a plan (renderPlan.ts) and are a stage before the cuts: the part of the take
// that was chosen goes in where the passage was, with its gain and fades, so the stages after it work on a
// recording that has it in place. Where the recording plays right up to a take the two are crossfaded, inside
// the take: the recording runs on for a few ms into the passage as the take comes in, and comes back the
// same way at its end. So the length stays exact here too, and nothing outside the passage changes. The plan's
// frames decide where everything goes (layOut), which keeps the output on the plan to the sample.
//
// With `loudness` the output is leveled to that integrated loudness (LUFS): a first pass through
// ffmpeg's loudnorm measures the edited audio, and the render applies one fixed gain with a peak
// limiter behind it. No compression, so the dynamics of the voice are untouched.

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readSync } from "node:fs";
import { stat } from "node:fs/promises";
import { Duplex, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Cut, Insert } from "./edits.js";
import type { RenderPlan } from "./renderPlan.js";

export type ExportFormat = "mp3" | "wav";

/** Total length of the crossfade at each join. */
export const FADE_SECONDS = 0.01;

/** A stretch of input frames and what happens to it. `join` (half the fade, in frames) marks the parts of a join. */
interface Region {
  kind: "keep" | "drop" | "in" | "out" | "mix"; // out: held back for the fade; mix: fade-in mixed with what was held
  start: number;
  end: number;
  join?: number;
}

/**
 * Removes cut ranges from interleaved float samples fed through push() in any chunk sizes, then end().
 * Pure and synchronous, so it can be tested on plain arrays.
 */
export class Cutter {
  private readonly regions: Region[] = [];
  private readonly fade: Float32Array;
  private region = 0;
  private position = 0; // frames of input seen

  constructor(cuts: readonly Cut[], sampleRate: number, private readonly channels: number, fadeSeconds = FADE_SECONDS) {
    const frames = cutFrames(cuts, sampleRate);
    // Kept parts between them; the last runs to the end of the input, whatever its length.
    const kept: [number, number][] = [];
    let from = 0;
    for (const [start, end] of frames) {
      if (start > from) kept.push([from, start]);
      from = end;
    }
    kept.push([from, Infinity]);

    const fade = Math.round(fadeSeconds * sampleRate);
    const half = Math.floor(fade / 2);
    this.fade = new Float32Array(2 * half * channels);
    const length = (part: [number, number]) => part[1] - part[0];
    const add = (region: Region) => { if (region.end > region.start) this.regions.push(region); };

    let cursor = kept[0]![0];
    add({ kind: "drop", start: 0, end: cursor });
    if (cursor > 0) { // a cut at the very start: fade in rather than start mid-waveform
      const n = Math.min(fade, Math.floor(length(kept[0]!) / 2));
      add({ kind: "in", start: cursor, end: cursor + n });
      cursor += n;
    }
    for (let k = 0; k + 1 < kept.length; k++) {
      const [, a] = kept[k]!;
      const b = kept[k + 1]![0];
      // Shorter fades where the cut or a neighboring part is too short to give the fade room.
      const h = Math.min(half, Math.floor((b - a) / 2), Math.floor(length(kept[k]!) / 2), Math.floor(length(kept[k + 1]!) / 2));
      add({ kind: "keep", start: cursor, end: a - h });
      add({ kind: "out", start: a - h, end: a + h, join: h });
      add({ kind: "drop", start: a + h, end: b - h, join: h });
      add({ kind: "mix", start: b - h, end: b + h, join: h });
      cursor = b + h;
    }
    add({ kind: "keep", start: cursor, end: Infinity });
  }

  /** Takes whole frames of interleaved samples and returns the kept (and crossfaded) ones. */
  push(input: Float32Array): Float32Array {
    const ch = this.channels;
    const frames = input.length / ch;
    const output = new Float32Array(input.length);
    let i = 0;
    let o = 0;
    while (i < frames) {
      const r = this.regions[this.region]!;
      const offset = this.position - r.start;
      const run = Math.min(frames - i, r.end - this.position);
      if (r.kind === "keep") {
        output.set(input.subarray(i * ch, (i + run) * ch), o * ch);
        o += run;
      } else if (r.kind === "out") {
        this.fade.set(input.subarray(i * ch, (i + run) * ch), offset * ch);
      } else if (r.kind === "in" || r.kind === "mix") {
        const n = r.end - r.start;
        for (let k = 0; k < run; k++) {
          const angle = (Math.PI / 2) * (offset + k + 0.5) / n;
          const gainIn = Math.sin(angle);
          const gainOut = Math.cos(angle);
          for (let c = 0; c < ch; c++) {
            const held = r.kind === "mix" ? this.fade[(offset + k) * ch + c]! * gainOut : 0;
            output[(o + k) * ch + c] = held + input[(i + k) * ch + c]! * gainIn;
          }
        }
        o += run;
      }
      i += run;
      this.position += run;
      if (this.position === r.end) this.region++;
    }
    return output.subarray(0, o * ch);
  }

  /**
   * The input ended. If it ended inside a cut (a cut running past the end of the audio), the audio
   * just before that cut was held back for a crossfade that will not come: fade it out instead.
   */
  end(): Float32Array {
    const r = this.regions[this.region]!;
    if (r.join === undefined || r.join === 0) return new Float32Array(0);
    const h = r.join;
    const seen = this.position - r.start;
    const from = r.kind === "mix" ? seen : 0;
    const to = r.kind === "out" ? Math.min(h, seen) : h;
    const ch = this.channels;
    const output = new Float32Array(Math.max(0, to - from) * ch);
    for (let t = from; t < to; t++) {
      const gain = Math.cos((Math.PI / 2) * (t + 0.5) / h);
      for (let c = 0; c < ch; c++) output[(t - from) * ch + c] = this.fade[t * ch + c]! * gain;
    }
    return output;
  }
}

/** Cuts in frames, clamped at zero, merged when they touch. */
export function cutFrames(cuts: readonly Cut[], sampleRate: number): [number, number][] {
  const frames: [number, number][] = [];
  for (const cut of cuts) {
    const start = Math.max(0, Math.round(cut.start * sampleRate));
    const end = Math.round(cut.end * sampleRate);
    if (end <= start) continue;
    const last = frames[frames.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else frames.push([start, end]);
  }
  return frames;
}

/** An insert placed on the cut output: `frames` of silence go in before output frame `at`. */
export interface PlacedInsert { at: number; frames: number }

/**
 * Where each insert goes in the cut output, in frames, sorted. An insert strictly inside a cut is
 * dropped; one at either edge of a cut is kept and lands at the join.
 */
export function placeInserts(cuts: readonly Cut[], inserts: readonly Insert[], sampleRate: number): PlacedInsert[] {
  const frames = cutFrames(cuts, sampleRate);
  const placed: PlacedInsert[] = [];
  for (const insert of inserts) {
    const at = Math.max(0, Math.round(insert.at * sampleRate));
    const length = Math.round(insert.duration * sampleRate);
    let removed = 0;
    let inside = false;
    for (const [start, end] of frames) {
      if (start >= at) break;
      if (at < end) { inside = true; break; }
      removed += end - start;
    }
    if (!inside && length > 0) placed.push({ at: at - removed, frames: length });
  }
  return placed.sort((a, b) => a.at - b.at);
}

/**
 * Adds silence to interleaved float samples fed through push() in any chunk sizes, then end(): the
 * second stage, after the Cutter. The `fade` frames before each silence fade out and the ones after
 * fade in, so the silence does not start or end with a click. Pure and synchronous, like the Cutter.
 */
export class Inserter {
  private next = 0;
  private position = 0; // frames of input seen

  private tonePosition = 0; // frames of room tone used so far; it runs on through the fades and pauses

  /** `tone` is a seamless loop of interleaved room tone (see loopTone) that fills the pauses in place of silence. */
  constructor(private readonly inserts: readonly PlacedInsert[], private readonly channels: number, private readonly fade: number,
    private readonly tone?: Float32Array) {}

  /** Writes `frames` of room tone at `gain` into output from frame `o`, adding to what is there. */
  private addTone(output: Float32Array, o: number, frames: number, gain = 1): void {
    const tone = this.tone;
    if (!tone || tone.length === 0) return;
    const ch = this.channels;
    const loop = tone.length / ch;
    for (let k = 0; k < frames; k++) {
      const t = (this.tonePosition + k) % loop;
      for (let c = 0; c < ch; c++) output[(o + k) * ch + c]! += tone[t * ch + c]! * gain;
    }
    this.tonePosition += frames;
  }

  /** Gain of input frame p from the fades around the inserts just before and just after it. */
  private gain(p: number): number {
    let gain = 1;
    const after = this.inserts[this.next];
    if (after && this.fade > 0 && after.at - p <= this.fade) gain *= Math.sin((Math.PI / 2) * (after.at - p - 0.5) / this.fade);
    const before = this.inserts[this.next - 1];
    if (before && this.fade > 0 && p - before.at < this.fade) gain *= Math.sin((Math.PI / 2) * (p - before.at + 0.5) / this.fade);
    return gain;
  }

  push(input: Float32Array): Float32Array {
    const ch = this.channels;
    const frames = input.length / ch;
    let extra = 0;
    for (let k = this.next; k < this.inserts.length && this.inserts[k]!.at < this.position + frames; k++) extra += this.inserts[k]!.frames;
    const output = new Float32Array((frames + extra) * ch); // starts as silence
    let o = 0;
    for (let i = 0; i < frames; i++) {
      const p = this.position + i;
      while (this.next < this.inserts.length && this.inserts[this.next]!.at <= p) {
        const length = this.inserts[this.next++]!.frames;
        this.addTone(output, o, length);
        o += length;
      }
      const gain = this.gain(p);
      for (let c = 0; c < ch; c++) output[o * ch + c] = input[i * ch + c]! * gain;
      // Equal-power crossfade: as the audio fades toward a pause, the room tone comes up under it.
      if (gain < 1) this.addTone(output, o, 1, Math.sqrt(Math.max(0, 1 - gain * gain)));
      o++;
    }
    this.position += frames;
    return output;
  }

  /** The input ended: silences placed at or past its end go last. */
  end(): Float32Array {
    let frames = 0;
    for (let k = this.next; k < this.inserts.length; k++) frames += this.inserts[k]!.frames;
    this.next = this.inserts.length;
    const output = new Float32Array(frames * this.channels);
    this.addTone(output, 0, frames);
    return output;
  }
}

/** Part of a take as it plays in an export. Everything is in frames. */
export interface SplicedTake {
  takeId: string;
  /** The first frame of the take that plays, and how many do. */
  from: number;
  frames: number;
  gain: number;
  fadeIn: number;
  fadeOut: number;
  /** Whether the recording plays right before it, and right after it: there the two are crossfaded. */
  afterRecording: boolean;
  beforeRecording: boolean;
}

/** Frames [start, end) of the recording do not play; `takes` do, one after the other. */
export interface Splice { start: number; end: number; takes: SplicedTake[] }

/** Reads `frames` frames of a take's decoded audio, interleaved, into a new array. A frame past the take's end is silent. */
export type ReadTake = (takeId: string, from: number, frames: number) => Float32Array;

/** Frames of a take read and passed on at a time, so a long one is never in memory whole. */
const TAKE_BLOCK = 1 << 16;

/**
 * Puts takes in the place of stretches of the recording, fed through push() in any chunk sizes, then end(). It is
 * the stage before the Cutter, and like it pure and synchronous, but it gives its output in pieces: a take can be
 * much longer than the chunk that brings it on. `join` is the most the recording runs on under a take.
 */
export class Splicer {
  private next = 0;
  private position = 0; // frames of input seen
  /** The first and last `join` frames of the stretch being replaced: the recording running on, and coming back. */
  private leaving = new Float32Array(0);
  private returning = new Float32Array(0);

  constructor(private readonly splices: readonly Splice[], private readonly channels: number, private readonly join: number,
    private readonly read: ReadTake) {}

  *push(input: Float32Array): Generator<Float32Array> {
    const ch = this.channels;
    const frames = input.length / ch;
    for (let i = 0; i < frames;) {
      const splice = this.splices[this.next];
      const inside = splice !== undefined && this.position >= splice.start;
      const run = Math.min(frames - i, (inside ? splice.end : splice?.start ?? Infinity) - this.position);
      const samples = input.subarray(i * ch, (i + run) * ch);
      if (inside) this.hold(splice, samples);
      else yield samples;
      i += run;
      this.position += run;
      if (inside && this.position === splice.end) yield* this.play(splice);
    }
  }

  /** Keeps what the crossfades need of the replaced stretch. */
  private hold({ start, end }: Splice, samples: Float32Array): void {
    const ch = this.channels;
    const size = Math.min(this.join, end - start);
    if (this.position === start) {
      this.leaving = new Float32Array(size * ch);
      this.returning = new Float32Array(size * ch);
    }
    for (const [held, first] of [[this.leaving, start], [this.returning, end - size]] as const) {
      const from = Math.max(first, this.position);
      const to = Math.min(first + size, this.position + samples.length / ch);
      if (to > from) held.set(samples.subarray((from - this.position) * ch, (to - this.position) * ch), (from - first) * ch);
    }
  }

  private *play({ takes }: Splice): Generator<Float32Array> {
    const ch = this.channels;
    const held = this.leaving.length / ch;
    const rising = (k: number, n: number) => Math.sin((Math.PI / 2) * (k + 0.5) / n);
    const falling = (k: number, n: number) => Math.cos((Math.PI / 2) * (k + 0.5) / n);
    for (const take of takes) {
      const leave = take.afterRecording ? Math.min(held, take.fadeIn) : 0;
      const come = take.beforeRecording ? Math.min(held, take.fadeOut) : 0;
      for (let at = 0; at < take.frames; at += TAKE_BLOCK) {
        const samples = this.read(take.takeId, take.from + at, Math.min(TAKE_BLOCK, take.frames - at));
        for (let k = 0; k < samples.length / ch; k++) {
          const before = at + k; // frames of the take before this one
          const after = take.frames - 1 - before; // and after it
          const gain = take.gain * (before < take.fadeIn ? rising(before, take.fadeIn) : 1) * (after < take.fadeOut ? rising(after, take.fadeOut) : 1);
          for (let c = 0; c < ch; c++) {
            let sample = samples[k * ch + c]! * gain;
            if (before < leave) sample += this.leaving[before * ch + c]! * falling(before, leave);
            if (after < come) sample += this.returning[(held - 1 - after) * ch + c]! * falling(after, come);
            samples[k * ch + c] = sample;
          }
        }
        yield samples;
      }
    }
    this.next++;
    this.leaving = this.returning = new Float32Array(0);
  }

  /** The input ended: a passage that reaches its end, or comes after it, plays last. */
  *end(): Generator<Float32Array> {
    while (this.next < this.splices.length) yield* this.play(this.splices[this.next]!);
  }
}

/** The recording as an export decodes it. */
export interface Recording { sampleRate: number; channels: number; frames: number }

/** What each stage does. Cuts are on the recording as the splices leave it, inserts on what the cuts leave of that. */
export interface Layout { splices: Splice[]; cuts: Cut[]; inserts: PlacedInsert[] }

/**
 * Turns a plan into the stages' work, so that everything starts on the frame the plan says. Rounding makes a
 * stretch of the plan a frame longer or shorter than the same stretch of the recording; what is skipped next, or the
 * pause that follows, makes up for it, so it never adds up. `join` is the crossfade, in frames, of a take with no fade of its own.
 */
export function layOut(plan: RenderPlan, { sampleRate, frames: total }: Pick<Recording, "sampleRate" | "frames">, join: number): Layout {
  const layout: Layout = { splices: [], cuts: [], inserts: [] };
  const frame = (seconds: number) => Math.round(seconds * sampleRate);
  let takes: SplicedTake[] = []; // that play since the recording last did
  let position = 0; // where in the recording it last stopped
  let spliced = 0; // the same place once the takes are in
  let cut = 0; // frames cut before it
  let written = 0; // frames of output

  /** The recording goes on from frame `to`. What it skips makes room for the takes since it stopped, or is a cut. */
  const skipTo = (to: number) => {
    const skipped = Math.max(0, to - position);
    if (takes.length) {
      layout.splices.push({ start: position, end: position + skipped, takes });
      takes = [];
    } else if (skipped) {
      layout.cuts.push({ start: spliced / sampleRate, end: (spliced + skipped) / sampleRate });
      spliced += skipped;
      cut += skipped;
    }
    position += skipped;
  };

  for (const [i, segment] of plan.segments.entries()) {
    const next = plan.segments[i + 1]?.kind;
    let frames = Math.max(0, segment.outputEndFrame - written);
    if (segment.kind === "source") {
      skipTo(frame(segment.sourceStartSeconds));
      // Before a pause the recording stops where it will go on after it, so no frame is lost or played twice.
      if (next === "silence") frames = Math.max(0, frame(segment.sourceEndSeconds) - position);
      position += frames;
      spliced += frames;
    } else if (segment.kind === "take") {
      const fade = (seconds: number) => Math.min(frame(seconds) || join, Math.floor(frames / 2));
      takes.push({
        takeId: segment.takeId!, from: frame(segment.sourceStartSeconds), frames, gain: segment.gain, fadeIn: fade(segment.fadeInSeconds), fadeOut: fade(segment.fadeOutSeconds),
        afterRecording: plan.segments[i - 1]?.kind === "source", beforeRecording: next === "source",
      });
      spliced += frames;
    } else if (frames) {
      layout.inserts.push({ at: spliced - cut, frames });
    }
    written += frames;
  }
  // What is left does not play, unless it is the frame rounding can leave: then the recording just runs to its end.
  // A cut there goes on past the end, so that what plays before it fades out (see Cutter.end).
  if (takes.length || total - position > 1) skipTo(total + join);
  return layout;
}

/** Length of the room tone sample, and of the blocks its search works in. */
export const TONE_SECONDS = 0.5;
const TONE_BLOCK_SECONDS = 0.05;

/**
 * Finds the quietest TONE_SECONDS of interleaved float samples fed through push(): the recording's
 * room tone. It looks at whole 50 ms blocks, skips the first and last quarter second (fades, clicks
 * of a recorder starting and stopping) and keeps only the samples of the best window so far.
 */
export class ToneFinder {
  private readonly block: number;   // frames per block
  private readonly window: number;  // blocks per window
  private readonly skip: number;    // blocks ignored at either end
  private readonly recent: Float32Array[] = []; // the last `window + skip` whole blocks
  private readonly energies: number[] = [];
  private current: Float32Array;
  private filled = 0;
  private blocks = 0;
  private best?: { energy: number; samples: Float32Array };

  constructor(sampleRate: number, private readonly channels: number, seconds = TONE_SECONDS) {
    this.block = Math.max(1, Math.round(TONE_BLOCK_SECONDS * sampleRate));
    this.window = Math.max(1, Math.round(seconds / TONE_BLOCK_SECONDS));
    this.skip = Math.round(0.25 / TONE_BLOCK_SECONDS);
    this.current = new Float32Array(this.block * channels);
  }

  push(input: Float32Array): void {
    let i = 0;
    while (i < input.length) {
      const n = Math.min(input.length - i, this.current.length - this.filled);
      this.current.set(input.subarray(i, i + n), this.filled);
      this.filled += n;
      i += n;
      if (this.filled === this.current.length) this.closeBlock();
    }
  }

  private closeBlock(): void {
    let energy = 0;
    for (const x of this.current) energy += x * x;
    this.recent.push(this.current);
    this.energies.push(energy);
    this.current = new Float32Array(this.block * this.channels);
    this.filled = 0;
    this.blocks++;
    // The window that ends `skip` blocks ago, so the last quarter second never counts.
    const keep = this.window + this.skip;
    if (this.recent.length > keep) { this.recent.shift(); this.energies.shift(); }
    if (this.recent.length < keep || this.blocks - keep < this.skip) return;
    let sum = 0;
    for (let k = 0; k < this.window; k++) sum += this.energies[k]!;
    if (!this.best || sum < this.best.energy) {
      const samples = new Float32Array(this.window * this.block * this.channels);
      for (let k = 0; k < this.window; k++) samples.set(this.recent[k]!, k * this.block * this.channels);
      this.best = { energy: sum, samples };
    }
  }

  /** The quietest window found, or undefined when the audio was too short to have one. */
  result(): Float32Array | undefined {
    return this.best?.samples;
  }
}

/**
 * Makes a stretch of room tone loop without a click: its last `overlap` frames are crossfaded
 * (equal power, since noise is uncorrelated) into its first ones, and the loop is that much shorter.
 */
export function loopTone(samples: Float32Array, channels: number, overlap: number): Float32Array {
  const frames = samples.length / channels;
  const n = Math.min(overlap, Math.floor(frames / 2));
  if (n <= 0) return samples;
  const loop = samples.slice(0, (frames - n) * channels);
  for (let k = 0; k < n; k++) {
    const angle = (Math.PI / 2) * (k + 0.5) / n;
    for (let c = 0; c < channels; c++) {
      loop[k * channels + c] = samples[k * channels + c]! * Math.sin(angle) + samples[(frames - n + k) * channels + c]! * Math.cos(angle);
    }
  }
  return loop;
}

/** A pass-through that shows every chunk of interleaved float PCM to `see`, in whole samples. */
function tapStream(see: (samples: Float32Array) => void): Transform {
  let rest = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const usable = data.length - (data.length % 4);
      rest = Buffer.from(data.subarray(usable));
      const aligned = data.byteOffset % 4 === 0 ? data : Buffer.from(data);
      see(new Float32Array(aligned.buffer, aligned.byteOffset, usable / 4));
      callback(null, chunk);
    },
  });
}

/** A Cutter or an Inserter: takes interleaved float samples in chunks and returns what to keep. */
interface Stage { push(input: Float32Array): Float32Array; end(): Float32Array }

/** The Cutter as a stream of little-endian 32-bit float PCM bytes (ffmpeg's f32le). */
export function cutStream(cutter: Stage, channels: number): Transform {
  const frameBytes = 4 * channels;
  let rest = Buffer.alloc(0);
  const bytes = (samples: Float32Array) => Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const usable = data.length - (data.length % frameBytes);
      rest = Buffer.from(data.subarray(usable));
      // Float32Array needs 4-byte alignment; pipe chunks usually have it, so copy only when they do not.
      const aligned = data.byteOffset % 4 === 0 ? data : Buffer.from(data);
      callback(null, bytes(cutter.push(new Float32Array(aligned.buffer, aligned.byteOffset, usable / 4))));
    },
    flush(callback) {
      callback(null, bytes(cutter.end()));
    },
  });
}

/** The Splicer as a stream of the same bytes. A generator, so a long take waits for ffmpeg to keep up. */
function spliceStream(splicer: Splicer, channels: number): Duplex {
  const frameBytes = 4 * channels;
  const bytes = (samples: Float32Array) => Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  return Duplex.from(async function* (source: AsyncIterable<Buffer>) {
    let rest = Buffer.alloc(0);
    for await (const chunk of source) {
      const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const usable = data.length - (data.length % frameBytes);
      rest = Buffer.from(data.subarray(usable));
      const aligned = data.byteOffset % 4 === 0 ? data : Buffer.from(data);
      for (const samples of splicer.push(new Float32Array(aligned.buffer, aligned.byteOffset, usable / 4))) yield bytes(samples);
    }
    for (const samples of splicer.end()) yield bytes(samples);
  });
}

export interface Tools { ffmpeg: string; ffprobe: string }
const defaultTools: Tools = { ffmpeg: process.env.FFMPEG ?? "ffmpeg", ffprobe: process.env.FFPROBE ?? "ffprobe" };

function finished(child: ChildProcess, what: string): Promise<string> {
  let stderr = "";
  child.stderr?.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-2000); });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(stderr) : reject(new Error(`${what} failed (${code}): ${stderr.trim()}`))));
  });
}

export async function probe(input: string, tools: Tools = defaultTools): Promise<{ sampleRate: number; channels: number }> {
  const child = spawn(tools.ffprobe, ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate,channels", "-of", "json", input],
    { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout!.on("data", (data: Buffer) => { out += data.toString(); });
  await finished(child, "ffprobe");
  const stream = (JSON.parse(out) as { streams?: { sample_rate?: string; channels?: number }[] }).streams?.[0];
  const sampleRate = Number(stream?.sample_rate);
  const channels = Number(stream?.channels);
  if (!(sampleRate > 0) || !(channels > 0)) throw new Error("The file has no audio stream.");
  return { sampleRate, channels };
}

/**
 * The recording as the export decodes it (more than two channels are mixed to stereo), and exactly how long that is.
 * It is read through once to count: the length in an MP3's or M4A's header can be off by a few codec frames.
 */
export async function measureRecording(input: string, tools: Tools = defaultTools): Promise<Recording> {
  const { sampleRate, channels: sourceChannels } = await probe(input, tools);
  const channels = Math.min(sourceChannels, 2);
  const decoder = spawn(tools.ffmpeg, ffmpegArgs(input, "", "wav", sampleRate, channels).decode, { stdio: ["ignore", "pipe", "pipe"] });
  let bytes = 0;
  decoder.stdout!.on("data", (data: Buffer) => { bytes += data.length; });
  await finished(decoder, "Decoding");
  return { sampleRate, channels, frames: Math.floor(bytes / (4 * channels)) };
}

/** A take as raw float PCM in a file, at the sample rate and channels of the recording it goes into. */
export interface DecodedTake { path: string; frames: number }

/**
 * Decodes a take, or the first `seconds` of it, to the file `path`. ffmpeg's own mixing would make a mono take 3 dB
 * quieter in a stereo recording and a stereo one 3 dB louder in a mono recording, so the channels are mixed here.
 */
export async function decodeTake(input: string, path: string, seconds: number, recording: Pick<Recording, "sampleRate" | "channels">, tools: Tools = defaultTools): Promise<DecodedTake> {
  const { channels: takeChannels } = await probe(input, tools);
  const { sampleRate, channels } = recording;
  const mix = takeChannels === 1 && channels === 2 ? ["-af", "pan=stereo|c0=c0|c1=c0"]
    : takeChannels === 2 && channels === 1 ? ["-af", "pan=mono|c0=0.5*c0+0.5*c1"] : [];
  const decoder = spawn(tools.ffmpeg, ["-v", "error", "-nostdin", "-y", "-i", input, "-map", "0:a:0", "-vn", ...mix, "-t", seconds.toFixed(3),
    "-f", "f32le", "-ar", String(sampleRate), "-ac", String(channels), path], { stdio: ["ignore", "ignore", "pipe"] });
  await finished(decoder, "Decoding a take");
  return { path, frames: Math.floor((await stat(path)).size / (4 * channels)) };
}

/** Frames of a file decodeTake wrote, from its descriptor. */
function readFrames(file: number, from: number, frames: number, channels: number): Float32Array {
  const samples = new Float32Array(frames * channels);
  const bytes = new Uint8Array(samples.buffer);
  for (let done = 0; done < bytes.length;) {
    const read = readSync(file, bytes, done, bytes.length - done, from * channels * 4 + done);
    if (read === 0) break; // the take's end, which rounding can put a frame early: what is left stays silent
    done += read;
  }
  return samples;
}

/** The arguments of the two ffmpeg processes: decode to raw float PCM on stdout, encode it from stdin. */
export function ffmpegArgs(input: string, output: string, format: ExportFormat, sampleRate: number, channels: number, gainDb?: number) {
  const pcm = ["-f", "f32le", "-ar", String(sampleRate), "-ac", String(channels)];
  // One fixed gain, then a limiter that only acts on the few peaks the gain pushes past the ceiling.
  const level = gainDb === undefined ? []
    : ["-af", `volume=${gainDb.toFixed(2)}dB,alimiter=limit=${PEAK_CEILING.toFixed(3)}:level=false:attack=5:release=50`];
  const codec = format === "mp3"
    ? ["-c:a", "libmp3lame", "-b:a", channels === 1 ? "128k" : "192k", ...(sampleRate > 48000 ? ["-ar", "48000"] : [])]
    : ["-c:a", "pcm_s24le"];
  return {
    decode: ["-v", "error", "-nostdin", "-i", input, "-map", "0:a:0", "-vn", ...pcm, "pipe:1"],
    encode: ["-v", "error", "-nostdin", "-y", ...pcm, "-i", "pipe:0", ...level, ...codec, output],
    // Reads the same PCM and prints loudnorm's measurements as JSON on stderr; writes nothing.
    measure: ["-hide_banner", "-nostats", "-nostdin", ...pcm, "-i", "pipe:0", "-af", "loudnorm=print_format=json", "-f", "null", "-"],
  };
}

/** Spoken-word loudness for stereo; a mono file plays from both speakers, so it is 3 LU lower to sound the same. */
export const TARGET_LUFS = -16;
export const targetLoudness = (channels: number) => (channels === 1 ? TARGET_LUFS - 3 : TARGET_LUFS);
/** Sample peaks are held under this (-1.5 dBFS), leaving room for what MP3 encoding adds. */
const PEAK_CEILING = 10 ** (-1.5 / 20);
/** Never more gain than this: a near-silent file is left quiet rather than turned into noise. */
const MAX_GAIN_DB = 30;

/** The integrated loudness (LUFS) in loudnorm's JSON report, or undefined when there is none (silence). */
export function measuredLoudness(stderr: string): number | undefined {
  const match = /"input_i"\s*:\s*"(-?[\d.]+|-?inf)"/.exec(stderr);
  const value = match ? Number(match[1]) : NaN;
  return Number.isFinite(value) && value > -70 ? value : undefined;
}

/** The gain that takes `measured` LUFS to `target`, or undefined when there is nothing worth changing. */
export function levelGain(measured: number | undefined, target: number): number | undefined {
  if (measured === undefined) return undefined;
  const gain = Math.min(target - measured, MAX_GAIN_DB);
  return Math.abs(gain) < 0.1 ? undefined : gain;
}

export interface RenderOptions {
  tools?: Tools;
  fadeSeconds?: number;
  inserts?: readonly Insert[];
  /** Fill added pauses with the recording's own room tone in place of digital silence. */
  roomTone?: boolean;
  /** Level the output to this integrated loudness in LUFS (see targetLoudness). */
  loudness?: (channels: number) => number;
  log?: (message: string) => void;
}

/**
 * Writes `input` minus `cuts`, plus pauses at `inserts`, to `output`, keeping its sample rate and
 * channels (more than two are mixed to stereo). With `roomTone` or `loudness` the input is decoded
 * twice: once to listen (find the room tone, measure the loudness of the edit), once to write.
 */
export async function renderFile(input: string, output: string, cuts: readonly Cut[], format: ExportFormat, options: RenderOptions = {}): Promise<void> {
  const { sampleRate, channels: sourceChannels } = await probe(input, options.tools);
  const layout = { splices: [], cuts: [...cuts], inserts: placeInserts(cuts, options.inserts ?? [], sampleRate) };
  await render(input, output, format, { sampleRate, channels: Math.min(sourceChannels, 2) }, layout, options);
}

/**
 * Writes what `plan` says to `output`: the recording at `input` with its cuts, pauses and re-recorded passages.
 * `takes` has the takes it plays, by their id.
 */
export async function renderPlan(input: string, output: string, plan: RenderPlan, recording: Recording, takes: ReadonlyMap<string, DecodedTake>,
  options: Omit<RenderOptions, "inserts"> = {}): Promise<void> {
  const files = new Map<string, number>();
  try {
    for (const [takeId, { path }] of takes) files.set(takeId, openSync(path, "r"));
    const join = Math.round((options.fadeSeconds ?? FADE_SECONDS) * recording.sampleRate);
    await render(input, output, plan.format, recording, layOut(plan, recording, join), options,
      (takeId, from, frames) => readFrames(files.get(takeId)!, from, frames, recording.channels));
  } finally {
    for (const file of files.values()) closeSync(file);
  }
}

/** Runs the input through ffmpeg, the stages a layout asks for and ffmpeg again: once to listen when that is needed, once to write. */
async function render(input: string, output: string, format: ExportFormat, { sampleRate, channels }: Pick<Recording, "sampleRate" | "channels">,
  { splices, cuts, inserts: placed }: Layout, options: RenderOptions, readTake?: ReadTake): Promise<void> {
  const tools = options.tools ?? defaultTools;
  const join = Math.round((options.fadeSeconds ?? FADE_SECONDS) * sampleRate);
  const fade = Math.floor(join / 2);
  const wantTone = !!options.roomTone && placed.length > 0;

  /** Decodes, edits and feeds the result to an ffmpeg run with `sinkArgs`; returns that run's stderr. */
  const run = async (sinkArgs: string[], what: string, tone?: Float32Array, finder?: ToneFinder): Promise<string> => {
    const decoder = spawn(tools.ffmpeg, ffmpegArgs(input, output, format, sampleRate, channels).decode, { stdio: ["ignore", "pipe", "pipe"] });
    const sink = spawn(tools.ffmpeg, sinkArgs, { stdio: ["pipe", "ignore", "pipe"] });
    const stages: Duplex[] = [
      ...(finder ? [tapStream((samples) => finder.push(samples))] : []),
      ...(splices.length ? [spliceStream(new Splicer(splices, channels, join, readTake!), channels)] : []),
      cutStream(new Cutter(cuts, sampleRate, channels, options.fadeSeconds), channels),
      ...(placed.length ? [cutStream(new Inserter(placed, channels, fade, tone), channels)] : []),
    ];
    try {
      const [, stderr] = await Promise.all([
        finished(decoder, "Decoding"),
        finished(sink, what),
        pipeline([decoder.stdout!, ...stages, sink.stdin!]),
      ]);
      return stderr;
    } catch (error) {
      decoder.kill("SIGKILL");
      sink.kill("SIGKILL");
      throw error;
    }
  };

  let tone: Float32Array | undefined;
  let gain: number | undefined;
  if (wantTone || options.loudness) {
    // Leveling is a finish, not the edit: if the listening pass fails, the export still goes out, unleveled.
    try {
      const finder = wantTone ? new ToneFinder(sampleRate, channels) : undefined;
      const report = await run(ffmpegArgs(input, output, format, sampleRate, channels).measure, "Measuring", undefined, finder);
      const found = finder?.result();
      if (found) tone = loopTone(found, channels, Math.round(0.02 * sampleRate));
      if (options.loudness) gain = levelGain(measuredLoudness(report), options.loudness(channels));
    } catch (error) {
      options.log?.(`The listening pass failed, so the export is not leveled: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // A take turned up can peak past full scale, so leveling keeps its limiter even where it has no gain to apply.
  if (options.loudness && splices.some((splice) => splice.takes.some((take) => take.gain > 1))) gain ??= 0;
  await run(ffmpegArgs(input, output, format, sampleRate, channels, gain).encode, "Encoding", tone);
}
