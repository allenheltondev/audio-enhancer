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
// Takes (replacements) are a third stage, and only for an edit that has some: each plays in place of a
// stretch of the recording, at its own gain and with its own fades, crossfaded with the recording at each
// end like a cut. What plays where comes from the plan in renderPlan.ts, to the sample.
//
// With `loudness` the output is leveled to that integrated loudness (LUFS): a first pass through
// ffmpeg's loudnorm measures the edited audio, and the render applies one fixed gain with a peak
// limiter behind it. No compression, so the dynamics of the voice are untouched.

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readSync } from "node:fs";
import { stat } from "node:fs/promises";
import { Duplex, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Cut, Insert, Replacement } from "./edits.js";
import { fitRange, planReplacementRender, type RefusalReason, type RenderPlan, type RenderPlanInput } from "./renderPlan.js";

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

/** A take placed on the edited recording: it plays in place of `replaced` frames of it from frame `at`. */
export interface Splice {
  at: number;
  replaced: number;
  /** Length of the part of the take that plays, which need not be what it replaces. */
  frames: number;
  /** The interleaved samples of that part: `frames` of them from frame `from`. */
  read(from: number, frames: number): Float32Array;
  /** Linear. */
  gain: number;
  /** The take's own fades, in frames. */
  fadeIn: number;
  fadeOut: number;
  /** Whether the recording plays right up to the take, and right on after it. Those ends are crossfaded with it. */
  follows: boolean;
  leads: boolean;
}

/** Frames of a take put out at a time. */
const TAKE_BLOCK = 1 << 16;

/**
 * Plays takes in place of stretches of the interleaved float samples fed through push() in any chunk sizes, then
 * end(): the third stage, after the Cutter and the Inserter. At each join the recording runs a few ms on into
 * what was replaced (or comes back a few ms before the take is over) while the take fades in (or out), so there is
 * no click and no gap, and the take is exactly as long as asked. Every end of a take fades at least that much.
 *
 * Pure and synchronous like the other two, but a take can be minutes long, so its audio is read and put out in blocks.
 */
export class Splicer {
  private next = 0;
  private position = 0; // frames of input seen
  private readonly head: Float32Array; // the first frames of what is being replaced, which the recording fades out over
  private readonly tail: Float32Array; // and the last ones, which it fades back in over

  constructor(private readonly splices: readonly Splice[], private readonly channels: number, private readonly fade: number) {
    this.head = new Float32Array(fade * channels);
    this.tail = new Float32Array(fade * channels);
  }

  *push(input: Float32Array): Generator<Float32Array> {
    const ch = this.channels;
    const frames = input.length / ch;
    let i = 0;
    while (i < frames) {
      const splice = this.splices[this.next];
      const inside = !!splice && this.position >= splice.at;
      const until = !splice ? Infinity : inside ? splice.at + splice.replaced : splice.at;
      const run = Math.min(frames - i, until - this.position);
      const part = input.subarray(i * ch, (i + run) * ch);
      if (inside) this.hold(splice, part);
      else if (run > 0) yield part;
      i += run;
      this.position += run;
      if (splice && this.position === splice.at + splice.replaced) {
        yield* this.play(splice);
        this.next++;
      }
    }
  }

  /** The input ended: takes that go at its end, or that it did not reach, play now. */
  *end(): Generator<Float32Array> {
    for (; this.next < this.splices.length; this.next++) yield* this.play(this.splices[this.next]!);
  }

  /** Frames the recording overlaps the take at either end: fewer than the fade where one of them is too short. */
  private overlap(splice: Splice): number {
    return Math.min(this.fade, Math.floor(splice.frames / 2), splice.replaced);
  }

  /** Keeps the two ends of what is being replaced; `part` is the next of it. */
  private hold(splice: Splice, part: Float32Array): void {
    const ch = this.channels;
    const overlap = this.overlap(splice);
    const offset = this.position - splice.at;
    if (offset < overlap) this.head.set(part.subarray(0, (overlap - offset) * ch), offset * ch);
    const tail = splice.replaced - overlap;
    const skip = Math.max(0, tail - offset);
    this.tail.set(part.subarray(skip * ch), Math.max(0, offset - tail) * ch);
  }

  private *play(splice: Splice): Generator<Float32Array> {
    const ch = this.channels;
    const overlap = this.overlap(splice);
    const edge = Math.min(this.fade, Math.floor(splice.frames / 2));
    const fadeIn = Math.max(splice.fadeIn, edge);
    const fadeOut = Math.max(splice.fadeOut, edge);
    const quarter = Math.PI / 2; // equal-power fades: a sine up, its cosine down
    for (let from = 0; from < splice.frames; from += TAKE_BLOCK) {
      const frames = Math.min(TAKE_BLOCK, splice.frames - from);
      const take = splice.read(from, frames);
      const output = new Float32Array(frames * ch);
      for (let k = 0; k < frames; k++) {
        const played = from + k;
        const left = splice.frames - played - 1;
        let gain = splice.gain;
        if (played < fadeIn) gain *= Math.sin(quarter * (played + 0.5) / fadeIn);
        if (left < fadeOut) gain *= Math.sin(quarter * (left + 0.5) / fadeOut);
        const out = splice.follows && played < overlap ? Math.cos(quarter * (played + 0.5) / overlap) : 0;
        const back = splice.leads && left < overlap ? Math.cos(quarter * (left + 0.5) / overlap) : 0;
        for (let c = 0; c < ch; c++) {
          let sample = take[k * ch + c]! * gain;
          if (out) sample += this.head[played * ch + c]! * out;
          if (back) sample += this.tail[(overlap - 1 - left) * ch + c]! * back;
          output[k * ch + c] = sample;
        }
      }
      yield output;
    }
    this.head.fill(0);
    this.tail.fill(0);
  }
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

const bytes = (samples: Float32Array) => Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);

/** Turns chunks of little-endian 32-bit float PCM bytes (ffmpeg's f32le) into whole frames of samples. */
function framer(channels: number): (chunk: Buffer) => Float32Array {
  const frameBytes = 4 * channels;
  let rest = Buffer.alloc(0);
  return (chunk) => {
    const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    const usable = data.length - (data.length % frameBytes);
    rest = Buffer.from(data.subarray(usable));
    // Float32Array needs 4-byte alignment; pipe chunks usually have it, so copy only when they do not.
    const aligned = data.byteOffset % 4 === 0 ? data : Buffer.from(data);
    return new Float32Array(aligned.buffer, aligned.byteOffset, usable / 4);
  };
}

/** A Cutter or an Inserter: takes interleaved float samples in chunks and returns what to keep. */
interface Stage { push(input: Float32Array): Float32Array; end(): Float32Array }

/** The Cutter as a stream of PCM bytes. */
export function cutStream(cutter: Stage, channels: number): Transform {
  const frames = framer(channels);
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      callback(null, bytes(cutter.push(frames(chunk))));
    },
    flush(callback) {
      callback(null, bytes(cutter.end()));
    },
  });
}

/** The Splicer as a stream of PCM bytes. It reads on in a take only as fast as the encoder keeps up, so memory stays flat. */
function spliceStream(splicer: Splicer, channels: number): Duplex {
  return Duplex.from(async function* (source: AsyncIterable<Buffer>) {
    const frames = framer(channels);
    for await (const chunk of source) for (const samples of splicer.push(frames(chunk))) yield bytes(samples);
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

/** Edits that cannot be rendered. Trying again does not help until they change; `message` tells the user what to change. */
export class RenderRefused extends Error {
  constructor(readonly reason: RefusalReason, message: string) {
    super(message);
    this.name = "RenderRefused";
  }
}

/** A replacement with the file its take is in. Without one (it could not be fetched) the export is refused. */
export interface ReplacementFile extends Replacement { file?: string }

/** How many frames a file decodes to. What a compressed file says about its own length is not exact, and a plan has to be. */
async function countFrames(input: string, sampleRate: number, channels: number, tools: Tools): Promise<number> {
  const decoder = spawn(tools.ffmpeg, ffmpegArgs(input, "", "wav", sampleRate, channels).decode, { stdio: ["ignore", "pipe", "pipe"] });
  let size = 0;
  decoder.stdout!.on("data", (chunk: Buffer) => { size += chunk.length; });
  await finished(decoder, "Decoding");
  return Math.floor(size / (4 * channels));
}

/** Decodes a take to a file of raw PCM like the recording's, where any part of it can be read to the sample. Returns its frames. */
async function decodeTake(file: string, pcm: string, sampleRate: number, channels: number, tools: Tools): Promise<number> {
  const { channels: own } = await probe(file, tools);
  // The recorder makes mono takes. In a stereo recording one plays on both sides as loud as it is; ffmpeg's own upmix takes 3 dB off.
  const upmix = own === 1 && channels === 2 ? ["-af", "pan=stereo|c0=c0|c1=c0"] : [];
  const { decode } = ffmpegArgs(file, "", "wav", sampleRate, channels);
  await finished(spawn(tools.ffmpeg, [...decode.slice(0, -1), ...upmix, "-y", pcm], { stdio: ["ignore", "ignore", "pipe"] }), "Decoding a take");
  return Math.floor((await stat(pcm)).size / (4 * channels));
}

/** Reads frames of a file of raw PCM. Past its end there is silence. */
function readPcm(pcm: string, channels: number, from: number, frames: number): Float32Array {
  const samples = new Float32Array(frames * channels);
  const file = openSync(pcm, "r");
  try { readSync(file, samples, 0, samples.byteLength, from * channels * 4); } finally { closeSync(file); }
  return samples;
}

/** What each of the three stages does to render an edit. */
interface Stages { cuts: readonly Cut[]; placed: PlacedInsert[]; splices: Splice[] }

/**
 * Divides a plan with takes in it between the stages. Its times have to be whole samples, so that its frames are
 * the ones the stages count. Where the recording is gone next to a take, replaced or cut, all of it is the Splicer's
 * to take out: then the recording fades over the audio that really came next, and really came before.
 *
 * `ends` is where each replaced stretch of the recording ends, in order, and `length` the whole recording, in frames.
 */
export function divide({ segments }: RenderPlan, ends: readonly number[], length: number, sampleRate: number,
  read: (takeId: string, from: number, frames: number) => Float32Array): Stages {
  const frame = (seconds: number) => Math.round(seconds * sampleRate);
  const cuts: Cut[] = [];
  const placed: PlacedInsert[] = [];
  const splices: Splice[] = [];
  let passed = 0; // frames of the recording gone by
  let kept = 0; // frames of it that come out of the Cutter
  let added = 0; // frames of silence the Inserter adds to those
  const cutTo = (to: number) => {
    if (to > passed) cuts.push({ start: passed / sampleRate, end: to / sampleRate });
    passed = to;
  };
  segments.forEach((segment, i) => {
    const frames = segment.outputEndFrame - segment.outputStartFrame;
    if (segment.kind === "source") {
      cutTo(frame(segment.sourceStartSeconds));
      passed += frames;
      kept += frames;
    } else if (segment.kind === "silence") {
      placed.push({ at: kept, frames });
      added += frames;
    } else {
      let next = i + 1;
      while (segments[next]?.kind === "silence") next++;
      const following = segments[next];
      const to = !following ? length : following.kind === "take" ? ends[splices.length]! : frame(following.sourceStartSeconds);
      const start = frame(segment.sourceStartSeconds);
      splices.push({
        at: kept + added, replaced: to - passed, frames, read: (from, count) => read(segment.takeId!, start + from, count),
        gain: segment.gain, fadeIn: frame(segment.fadeInSeconds), fadeOut: frame(segment.fadeOutSeconds),
        follows: segments[i - 1]?.kind === "source", leads: segments[i + 1]?.kind === "source",
      });
      kept += to - passed;
      passed = to;
    }
  });
  cutTo(length);
  return { cuts, placed, splices };
}

/**
 * Plans an export with takes in it and works out what each stage does. The takes are decoded into the directory
 * `output` is in, which is the caller's to clean up. Throws RenderRefused for edits that cannot be rendered.
 */
async function planTakes(input: string, output: string, cuts: readonly Cut[], format: ExportFormat, sampleRate: number, channels: number,
  tools: Tools, { inserts = [], replacements = [], source = "raw", log }: RenderOptions): Promise<Stages & { plan: RenderPlan }> {
  const takes = new Map<string, { pcm: string; seconds: number }>();
  for (const { takeId, file } of replacements) {
    if (!takeId || !file || takes.has(takeId)) continue;
    const pcm = `${output}.take-${takes.size + 1}.pcm`;
    try {
      takes.set(takeId, { pcm, seconds: (await decodeTake(file, pcm, sampleRate, channels, tools)) / sampleRate });
    } catch (error) {
      log?.(`Take ${takeId} could not be decoded: ${error instanceof Error ? error.message : String(error)}`); // the plan refuses it
    }
  }
  const length = await countFrames(input, sampleRate, channels, tools);

  // Every edge on a whole sample, the way the Cutter and the Inserter round them.
  const sample = (seconds: number) => Math.round(seconds * sampleRate) / sampleRate;
  const range = ({ start, end }: Cut) => ({ start: sample(start), end: sample(end) });
  const seconds = length / sampleRate;
  const parts = replacements.map((replacement) => {
    const takeDurationSeconds = takes.get(replacement.takeId ?? "")?.seconds ?? 0;
    return {
      ...replacement, takeDurationSeconds,
      original: range(fitRange(replacement.original, seconds)), trim: range(fitRange(replacement.trim, takeDurationSeconds)),
    };
  });
  const plan = planReplacementRender({
    durationSeconds: seconds, sampleRate, channels, format, source, cuts: cuts.map(range),
    inserts: inserts.map(({ at, duration }) => ({ at: sample(at), duration: sample(duration) })), replacements: parts,
  });
  if (!plan.ok) throw new RenderRefused(plan.reason, plan.message);
  const ends = parts.map(({ original }) => Math.round(original.end * sampleRate)).sort((a, b) => a - b);
  return { plan, ...divide(plan, ends, length, sampleRate, (takeId, from, frames) => readPcm(takes.get(takeId)!.pcm, channels, from, frames)) };
}

export interface RenderOptions {
  tools?: Tools;
  fadeSeconds?: number;
  inserts?: readonly Insert[];
  /** Takes that play in place of stretches of the recording. */
  replacements?: readonly ReplacementFile[];
  /** Which version of the recording `input` is, and its takes with it. */
  source?: RenderPlanInput["source"];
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
 *
 * With `replacements` it renders the plan it returns, which says where everything went. Edits that cannot
 * be rendered are refused (RenderRefused) before anything is written.
 */
export async function renderFile(input: string, output: string, cuts: readonly Cut[], format: ExportFormat, options: RenderOptions = {}): Promise<RenderPlan | undefined> {
  const tools = options.tools ?? defaultTools;
  const { sampleRate, channels: sourceChannels } = await probe(input, tools);
  const channels = Math.min(sourceChannels, 2);
  const planned = options.replacements?.length ? await planTakes(input, output, cuts, format, sampleRate, channels, tools, options) : undefined;
  const { cuts: removed, placed, splices }: Stages = planned ?? { cuts, placed: placeInserts(cuts, options.inserts ?? [], sampleRate), splices: [] };
  const fade = Math.floor(Math.round((options.fadeSeconds ?? FADE_SECONDS) * sampleRate) / 2);
  const wantTone = !!options.roomTone && placed.length > 0;

  /** Decodes, edits and feeds the result to an ffmpeg run with `sinkArgs`; returns that run's stderr. */
  const run = async (sinkArgs: string[], what: string, tone?: Float32Array, finder?: ToneFinder): Promise<string> => {
    const decoder = spawn(tools.ffmpeg, ffmpegArgs(input, output, format, sampleRate, channels).decode, { stdio: ["ignore", "pipe", "pipe"] });
    const sink = spawn(tools.ffmpeg, sinkArgs, { stdio: ["pipe", "ignore", "pipe"] });
    const stages: Duplex[] = [
      ...(finder ? [tapStream((samples) => finder.push(samples))] : []),
      cutStream(new Cutter(removed, sampleRate, channels, options.fadeSeconds), channels),
      ...(placed.length ? [cutStream(new Inserter(placed, channels, fade, tone), channels)] : []),
      ...(splices.length ? [spliceStream(new Splicer(splices, channels, fade), channels)] : []),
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
  // A take turned up can go past full scale in a file that needs no leveling itself: it gets the limiter all the same.
  if (gain === undefined && splices.some((splice) => splice.gain > 1)) gain = 0;
  await run(ffmpegArgs(input, output, format, sampleRate, channels, gain).encode, "Encoding", tone);
  return planned?.plan;
}
