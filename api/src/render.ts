// Renders an edited track: decode with ffmpeg to raw PCM on a pipe, drop the cut ranges in a stream,
// and encode from a pipe with a second ffmpeg. Memory stays flat however long the file or cut list is.
//
// Each join between two kept parts gets a short equal-power crossfade so there is no click. The fade
// is centred on the join: the part before fades out over its own audio running a few ms into the cut,
// while the part after fades in from a few ms before its start. So the output is exactly as long as
// a hard cut would make it (original length minus the cut ranges, to the sample), and the edited
// timeline that captions use stays exact.
//
// Added pauses (inserts) are a second stage on the cut output: digital silence of the requested
// length goes in at the insert's place on the edited timeline, with the audio either side faded out
// and in over a few ms (inside the audio, so the length stays exact: original minus cuts plus
// inserts). An insert strictly inside a cut is dropped; one at a cut's edge goes at the join.

import { spawn, type ChildProcess } from "node:child_process";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Cut, Insert } from "./edits.js";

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
      // Shorter fades where the cut or a neighbouring part is too short to give the fade room.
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

  constructor(private readonly inserts: readonly PlacedInsert[], private readonly channels: number, private readonly fade: number) {}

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
      while (this.next < this.inserts.length && this.inserts[this.next]!.at <= p) o += this.inserts[this.next++]!.frames;
      const gain = this.gain(p);
      for (let c = 0; c < ch; c++) output[o * ch + c] = input[i * ch + c]! * gain;
      o++;
    }
    this.position += frames;
    return output;
  }

  /** The input ended: silences placed at or past its end go last. */
  end(): Float32Array {
    let frames = 0;
    while (this.next < this.inserts.length) frames += this.inserts[this.next++]!.frames;
    return new Float32Array(frames * this.channels);
  }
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
export function ffmpegArgs(input: string, output: string, format: ExportFormat, sampleRate: number, channels: number) {
  const pcm = ["-f", "f32le", "-ar", String(sampleRate), "-ac", String(channels)];
  const codec = format === "mp3"
    ? ["-c:a", "libmp3lame", "-b:a", channels === 1 ? "128k" : "192k", ...(sampleRate > 48000 ? ["-ar", "48000"] : [])]
    : ["-c:a", "pcm_s24le"];
  return {
    decode: ["-v", "error", "-nostdin", "-i", input, "-map", "0:a:0", "-vn", ...pcm, "pipe:1"],
    encode: ["-v", "error", "-nostdin", "-y", ...pcm, "-i", "pipe:0", ...codec, output],
  };
}

/**
 * Writes `input` minus `cuts`, plus silence at `inserts`, to `output`, keeping its sample rate and
 * channels (more than two are mixed to stereo).
 */
export async function renderFile(input: string, output: string, cuts: readonly Cut[], format: ExportFormat,
  options: { tools?: Tools; fadeSeconds?: number; inserts?: readonly Insert[] } = {}): Promise<void> {
  const tools = options.tools ?? defaultTools;
  const { sampleRate, channels: sourceChannels } = await probe(input, tools);
  const channels = Math.min(sourceChannels, 2);
  const args = ffmpegArgs(input, output, format, sampleRate, channels);
  const placed = placeInserts(cuts, options.inserts ?? [], sampleRate);
  const fade = Math.floor(Math.round((options.fadeSeconds ?? FADE_SECONDS) * sampleRate) / 2);

  const decoder = spawn(tools.ffmpeg, args.decode, { stdio: ["ignore", "pipe", "pipe"] });
  const encoder = spawn(tools.ffmpeg, args.encode, { stdio: ["pipe", "ignore", "pipe"] });
  const cut = cutStream(new Cutter(cuts, sampleRate, channels, options.fadeSeconds), channels);
  try {
    await Promise.all([
      finished(decoder, "Decoding"),
      finished(encoder, "Encoding"),
      placed.length
        ? pipeline(decoder.stdout!, cut, cutStream(new Inserter(placed, channels, fade), channels), encoder.stdin!)
        : pipeline(decoder.stdout!, cut, encoder.stdin!),
    ]);
  } catch (error) {
    decoder.kill("SIGKILL");
    encoder.kill("SIGKILL");
    throw error;
  }
}
