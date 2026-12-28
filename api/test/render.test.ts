// Rendering tests. The Cutter is tested on plain arrays; renderFile and the worker run real ffmpeg
// (skipped when it is not installed) on generated tones, one frequency per second of audio, so the
// order of what was kept can be checked from the output itself.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { trackDigest, type ExportFormat, type ExportSource, type Take, type Track, type TrackExport } from "../src/app.js";
import { toEditedTime, cutsDigest, editsDigest, type Cut, type Insert, type Replacement } from "../src/edits.js";
import { runExport, type WorkerDeps } from "../src/exporter.js";
import { planReplacementRender, type PlannedReplacement } from "../src/render-plan.js";
import {
  Cutter, Inserter, RenderRefused, ToneFinder, ffmpegArgs, levelGain, loopTone, measuredLoudness, placeInserts, placePlan, renderFile, takeStream,
  targetLoudness, type PlacedTake,
} from "../src/render.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
const dir = mkdtempSync(join(tmpdir(), "render-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Largest sample-to-sample step, the signature of a click. */
function maxStep(samples: Float32Array, channels: number): number {
  let max = 0;
  for (let i = channels; i < samples.length; i++) max = Math.max(max, Math.abs(samples[i]! - samples[i - channels]!));
  return max;
}

// ---- Cutter on arrays ----

const ramp = (frames: number, channels = 1) => Float32Array.from({ length: frames * channels }, (_, i) => Math.floor(i / channels) + (i % channels) / 10);
function cutAll(cutter: Pick<Cutter, "push" | "end">, input: Float32Array, chunk: number, channels = 1): Float32Array {
  const parts: Float32Array[] = [];
  for (let i = 0; i < input.length; i += chunk * channels) parts.push(cutter.push(input.subarray(i, i + chunk * channels)));
  parts.push(cutter.end());
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

test("cutter: a hard cut (no fade) keeps exactly the frames outside the cuts, in order", () => {
  // Rate 10 frames/s so seconds map to whole frames: cuts frames [2,4) and [7,9).
  const out = cutAll(new Cutter([{ start: 0.2, end: 0.4 }, { start: 0.7, end: 0.9 }], 10, 1, 0), ramp(12), 5);
  assert.deepEqual([...out], [0, 1, 4, 5, 6, 9, 10, 11]);
  const stereo = cutAll(new Cutter([{ start: 0.2, end: 0.4 }], 10, 2, 0), ramp(5, 2), 3, 2);
  assert.deepEqual([...stereo].map((x) => Math.round(x * 10) / 10), [0, 0.1, 1, 1.1, 4, 4.1], "channels stay interleaved");
});

test("cutter: output length is the original minus the cuts, with or without fades, at start, middle and past the end", () => {
  const rate = 1000;
  const cases: [string, Cut[], number][] = [
    ["none", [], 5000],
    ["middle", [{ start: 1, end: 1.5 }, { start: 2, end: 2.25 }], 4250],
    ["start", [{ start: 0, end: 0.5 }], 4500],
    ["end", [{ start: 4.5, end: 5 }], 4500],
    ["past the end", [{ start: 4.5, end: 9 }], 4500],
    ["starts after the end", [{ start: 6, end: 7 }], 5000],
    ["ends just inside the fade", [{ start: 4.998, end: 9 }], 4998],
    ["touching cuts", [{ start: 1, end: 2 }, { start: 2, end: 3 }], 3000],
    ["tiny cut and tiny part", [{ start: 1, end: 1.001 }, { start: 1.002, end: 1.003 }], 4998],
    ["everything", [{ start: 0, end: 5 }], 0],
  ];
  for (const [name, cuts, expected] of cases) {
    for (const fade of [0, 0.01]) {
      for (const chunk of [1, 7, 4096]) {
        const out = cutAll(new Cutter(cuts, rate, 1, fade), ramp(5000), chunk);
        assert.equal(out.length, expected, `${name}, fade ${fade}, chunk ${chunk}`);
      }
    }
  }
});

test("cutter: chunk size does not change the output", () => {
  const cuts = [{ start: 0, end: 0.1 }, { start: 0.3, end: 0.35 }, { start: 0.6, end: 2 }];
  const input = Float32Array.from({ length: 2 * 44100 }, (_, i) => Math.sin(i / 7));
  const whole = cutAll(new Cutter(cuts, 44100, 2), input, 1 << 20, 2);
  for (const chunk of [1, 333, 4096]) assert.deepEqual(cutAll(new Cutter(cuts, 44100, 2), input, chunk, 2), whole, `chunk ${chunk}`);
});

test("cutter: an equal-power crossfade at a join sums the two sides with cos/sin gains", () => {
  // Constant 1 before the cut and 2 after it; a 10-frame fade at 1000 frames/s.
  const input = Float32Array.from({ length: 100 }, (_, i) => (i < 50 ? 1 : i < 60 ? 0 : 2));
  const out = cutAll(new Cutter([{ start: 0.05, end: 0.06 }], 1000, 1, 0.01), input, 100);
  assert.equal(out.length, 90);
  // Frames 45-54 of the output mix input 45-54 (fading out) with input 55-64 (fading in).
  for (let k = 0; k < 10; k++) {
    const angle = (Math.PI / 2) * (k + 0.5) / 10;
    const a = 45 + k < 50 ? 1 : 0;
    const b = 55 + k < 60 ? 0 : 2;
    assert.ok(Math.abs(out[45 + k]! - (a * Math.cos(angle) + b * Math.sin(angle))) < 1e-6, `frame ${45 + k}`);
  }
  assert.deepEqual([...out.subarray(0, 45)], Array(45).fill(1));
  assert.deepEqual([...out.subarray(55)], Array(35).fill(2));
});

// ---- Real ffmpeg ----

// ---- Inserter on arrays ----

test("inserts: placed on the cut output in frames; one strictly inside a cut is dropped, one at either edge kept", () => {
  const cuts = [{ start: 1, end: 2 }, { start: 3, end: 3.5 }];
  const inserts: Insert[] = [{ at: 0.5, duration: 0.2 }, { at: 1, duration: 0.1 }, { at: 1.5, duration: 1 }, { at: 2, duration: 0.3 }, { at: 4, duration: 0.25 }];
  assert.deepEqual(placeInserts(cuts, inserts, 10), [{ at: 5, frames: 2 }, { at: 10, frames: 1 }, { at: 10, frames: 3 }, { at: 25, frames: 3 }]);
  assert.deepEqual(placeInserts([], [{ at: 0, duration: 1 }], 100), [{ at: 0, frames: 100 }]);
});

test("inserter: silence of exactly the requested length at the place, in any chunk size, faded either side", () => {
  const input = ramp(20).map((x) => x + 1); // 1..20, never zero
  for (const chunk of [1, 3, 7, 20]) {
    const inserter = new Inserter([{ at: 5, frames: 3 }, { at: 12, frames: 2 }, { at: 20, frames: 4 }], 1, 0);
    const out = cutAll(inserter, input, chunk);
    assert.equal(out.length, 20 + 9, `chunk ${chunk}`);
    assert.deepEqual([...out], [1, 2, 3, 4, 5, 0, 0, 0, 6, 7, 8, 9, 10, 11, 12, 0, 0, 13, 14, 15, 16, 17, 18, 19, 20, 0, 0, 0, 0]);
  }
  // With fades the length is the same, the frames next to the silence are quieter and the rest untouched.
  const faded = cutAll(new Inserter([{ at: 10, frames: 5 }], 2, 4), ramp(20, 2).map((x) => x + 1), 6, 2);
  assert.equal(faded.length, (20 + 5) * 2);
  assert.ok(Math.abs(faded[9 * 2]!) < 10 * 0.25, "the last frame before the silence is faded down");
  assert.deepEqual([...faded.subarray(20, 30)], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.ok(faded[15 * 2]! < 11, "the first frame after it fades in");
  assert.equal(faded[0], 1);
  assert.equal(faded[24 * 2], 20);
});

test("render: ffmpeg decodes to raw float PCM on a pipe and encodes from one", () => {
  assert.deepEqual(ffmpegArgs("in.flac", "out.mp3", "mp3", 44100, 1), {
    decode: ["-v", "error", "-nostdin", "-i", "in.flac", "-map", "0:a:0", "-vn", "-f", "f32le", "-ar", "44100", "-ac", "1", "pipe:1"],
    encode: ["-v", "error", "-nostdin", "-y", "-f", "f32le", "-ar", "44100", "-ac", "1", "-i", "pipe:0", "-c:a", "libmp3lame", "-b:a", "128k", "out.mp3"],
    measure: ["-hide_banner", "-nostats", "-nostdin", "-f", "f32le", "-ar", "44100", "-ac", "1", "-i", "pipe:0", "-af", "loudnorm=print_format=json", "-f", "null", "-"],
  });
  // A gain adds one filter chain to the encode: the gain, then a limiter under the peak ceiling.
  const leveled = ffmpegArgs("in", "out.wav", "wav", 44100, 1, 6.5).encode;
  assert.equal(leveled[leveled.indexOf("-af") + 1], "volume=6.50dB,alimiter=limit=0.841:level=false:attack=5:release=50");
  assert.deepEqual(ffmpegArgs("in", "out.wav", "wav", 96000, 2).encode.slice(-3), ["-c:a", "pcm_s24le", "out.wav"]);
  assert.deepEqual(ffmpegArgs("in", "out.mp3", "mp3", 96000, 2).encode.slice(-7), ["-c:a", "libmp3lame", "-b:a", "192k", "-ar", "48000", "out.mp3"]);
});

const ffmpegTest = (name: string, fn: () => Promise<void> | void) => test(name, { skip: !hasFfmpeg && "ffmpeg is not installed" }, fn);

/** A phase-continuous tone per second (left channel); the right channel runs 1.5x higher. */
function writeTones(path: string, freqs: number[], rate: number, channels: number, codec = "pcm_s24le") {
  const frames = freqs.length * rate;
  const samples = new Float32Array(frames * channels);
  const phase = [0, 0];
  for (let i = 0; i < frames; i++) {
    const f = freqs[Math.floor(i / rate)]!;
    for (let c = 0; c < channels; c++) {
      phase[c]! += (2 * Math.PI * f * (c === 0 ? 1 : 1.5)) / rate;
      samples[i * channels + c] = 0.5 * Math.sin(phase[c]!);
    }
  }
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "f32le", "-ar", String(rate), "-ac", String(channels), "-i", "pipe:0", "-c:a", codec, path],
    { input: Buffer.from(samples.buffer) });
}

function decode(path: string, channels: number): Float32Array {
  const out = execFileSync("ffmpeg", ["-v", "error", "-i", path, "-f", "f32le", "-ac", String(channels), "pipe:1"], { maxBuffer: 1 << 30 });
  return new Float32Array(out.buffer, out.byteOffset, out.byteLength / 4);
}
const probeRate = (path: string) => Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=sample_rate", "-of", "csv=p=0", path]).toString().trim());

/** Frequency of one channel from its zero crossings over [from, from + seconds). */
function frequency(samples: Float32Array, rate: number, channels: number, channel: number, from: number, seconds = 0.1): number {
  let crossings = 0;
  const first = Math.round(from * rate);
  const last = Math.round((from + seconds) * rate);
  for (let i = first + 1; i < last; i++) {
    if ((samples[(i - 1) * channels + channel]! < 0) !== (samples[i * channels + channel]! < 0)) crossings++;
  }
  return crossings / 2 / seconds;
}

/** Checks the tone at a few points of each kept stretch, well away from tone changes and joins. */
function assertOrder(samples: Float32Array, rate: number, channels: number, freqs: number[], cuts: Cut[]) {
  const total = freqs.length;
  let checked = 0;
  for (let t = 0.05; t + 0.15 < total; t += 0.05) {
    const window = [t, t + 0.1];
    const nearEdge = (x: number) => Math.abs(x - Math.round(x)) < 0.02;
    const touchesCut = cuts.some((cut) => window[1]! + 0.02 > cut.start && window[0]! - 0.02 < cut.end);
    if (touchesCut || Math.floor(window[0]!) !== Math.floor(window[1]!) || nearEdge(window[0]!) || nearEdge(window[1]!)) continue;
    const at = toEditedTime(cuts, t);
    const expected = freqs[Math.floor(t)]!;
    for (let c = 0; c < channels; c++) {
      const f = frequency(samples, rate, channels, c, at);
      const want = expected * (c === 0 ? 1 : 1.5);
      assert.ok(Math.abs(f - want) <= want * 0.06 + 10, `original ${t.toFixed(2)}s -> edited ${at.toFixed(3)}s, channel ${c}: ${f} Hz, expected ${want} Hz`);
    }
    checked++;
  }
  assert.ok(checked > 10, `checked ${checked} windows`);
}

const freqs = [200, 300, 400, 500, 600, 250];
const cutsTotal = (cuts: Cut[], length: number) => cuts.reduce((n, c) => n + Math.max(0, Math.min(c.end, length) - c.start), 0);
/** A sine at 600 Hz, amplitude 0.5, steps by at most 0.043 per sample at 44.1 kHz; a hard cut can step by up to 1. */
const CLICK = 0.08;

for (const { name, rate, channels, cuts } of [
  { name: "mono 44.1 kHz, cuts in the middle", rate: 44100, channels: 1,
    cuts: [{ start: 0.8123, end: 1.9377 }, { start: 2.6061, end: 3.3333 }, { start: 4.4447, end: 4.6669 }] },
  { name: "stereo 48 kHz, cuts at the very start, middle and past the end", rate: 48000, channels: 2,
    cuts: [{ start: 0, end: 0.4321 }, { start: 1.7171, end: 2.2913 }, { start: 3.1415, end: 3.2 }, { start: 5.5, end: 9 }] },
]) {
  ffmpegTest(`render: ${name}: right length, right order, no clicks`, async () => {
    const input = join(dir, `tones-${channels}.wav`);
    writeTones(input, freqs, rate, channels);
    const output = join(dir, `edited-${channels}.wav`);
    await renderFile(input, output, cuts, "wav");
    assert.equal(probeRate(output), rate, "sample rate kept");
    const samples = decode(output, channels);
    const expected = freqs.length - cutsTotal(cuts, freqs.length);
    assert.ok(Math.abs(samples.length / channels / rate - expected) <= 2 / rate,
      `duration ${samples.length / channels / rate}s, expected ${expected}s`);
    assertOrder(samples, rate, channels, freqs, cuts);
    const step = maxStep(samples, channels);
    assert.ok(step < CLICK, `largest step ${step}`);

    // Control: the same cuts without the crossfade do click.
    const hard = join(dir, `hard-${channels}.wav`);
    await renderFile(input, hard, cuts, "wav", { fadeSeconds: 0 });
    const hardStep = maxStep(decode(hard, channels), channels);
    assert.ok(hardStep > 3 * CLICK, `a hard cut steps by ${hardStep}`);
  });
}

ffmpegTest("render: no cuts is a plain transcode, sample for sample", async () => {
  const input = join(dir, "plain.flac");
  writeTones(input, [300, 500], 44100, 1, "flac");
  const output = join(dir, "plain.wav");
  await renderFile(input, output, [], "wav");
  const a = decode(input, 1);
  const b = decode(output, 1);
  assert.equal(b.length, a.length);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff = Math.max(diff, Math.abs(a[i]! - b[i]!));
  assert.ok(diff < 1e-6, `max difference ${diff}`);
});

ffmpegTest("render: mp3, mono and stereo, has the edited length", async () => {
  for (const channels of [1, 2]) {
    const input = join(dir, `mp3-in-${channels}.flac`);
    writeTones(input, freqs, 44100, channels, "flac");
    const cuts = [{ start: 0.5, end: 1.25 }, { start: 3, end: 3.5 }];
    const output = join(dir, `out-${channels}.mp3`);
    await renderFile(input, output, cuts, "mp3");
    const seconds = decode(output, channels).length / channels / 44100;
    assert.ok(Math.abs(seconds - (freqs.length - 1.25)) < 0.03, `${channels} channel(s): ${seconds}s`);
    const bitrate = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=bit_rate", "-of", "csv=p=0", output]).toString());
    assert.ok(Math.abs(bitrate - (channels === 1 ? 128000 : 192000)) < 8000, `bit rate ${bitrate}`);
  }
});

ffmpegTest("render: one shortened pause and one added pause give the expected length, with real silence in the right place", async () => {
  const rate = 44100;
  const input = join(dir, "pauses-in.wav");
  writeTones(input, [300, 500, 700, 400], rate, 1);
  // A "pause" from 1.2 to 2.6 s kept at 0.4 s: the cut is the middle of it. Then 1.5 s of silence added at 3.0 s.
  const cuts = [{ start: 1.4, end: 2.4 }];
  const inserts = [{ at: 3, duration: 1.5 }];
  const output = join(dir, "pauses-out.wav");
  await renderFile(input, output, cuts, "wav", { inserts });
  const samples = decode(output, 1);
  const seconds = samples.length / rate;
  assert.ok(Math.abs(seconds - (4 - 1 + 1.5)) <= 2 / rate, `duration ${seconds}s, expected 4.5s`);
  // The silence: original 3.0 s is edited 2.0 s, and it runs to 3.5 s.
  let peak = 0;
  for (let i = Math.round(2.0 * rate); i < Math.round(3.5 * rate); i++) peak = Math.max(peak, Math.abs(samples[i]!));
  assert.equal(peak, 0, "digital silence");
  // The tones either side are where the edited timeline says: 700 Hz before the silence, 400 Hz after it.
  assert.ok(Math.abs(frequency(samples, rate, 1, 0, 1.75) - 700) < 50);
  assert.ok(Math.abs(frequency(samples, rate, 1, 0, 3.7) - 400) < 50);
  assert.ok(Math.abs(frequency(samples, rate, 1, 0, 0.3) - 300) < 30);
  assert.ok(maxStep(samples, 1) < CLICK, "faded in and out of the silence, no clicks");

  // An insert inside the cut does nothing.
  const inside = join(dir, "pauses-inside.wav");
  await renderFile(input, inside, cuts, "wav", { inserts: [{ at: 2, duration: 1 }] });
  assert.ok(Math.abs(decode(inside, 1).length / rate - 3) <= 2 / rate);
});

// ---- Room tone and loudness ----

/** Deterministic noise in [-1, 1). */
function noise(seed: number) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 31 - 1; };
}
const rms = (samples: Float32Array, from = 0, to = samples.length) => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += samples[i]! * samples[i]!;
  return Math.sqrt(sum / Math.max(1, to - from));
};

test("tone finder: picks the quietest half second, away from the ends, in any chunk size", () => {
  const rate = 1000;
  const random = noise(7);
  // 4 s: loud, except a quiet stretch from 2.0 to 2.7 s. The first and last quarter second are silent, and must not win.
  const input = Float32Array.from({ length: 4 * rate }, (_, i) =>
    i < 250 || i >= 3750 ? 0 : (i >= 2000 && i < 2700 ? 0.01 : 0.5) * random());
  for (const chunk of [1, 37, 1000, 4000]) {
    const finder = new ToneFinder(rate, 1);
    for (let i = 0; i < input.length; i += chunk) finder.push(input.subarray(i, i + chunk));
    const tone = finder.result()!;
    assert.equal(tone.length, 500, `chunk ${chunk}`);
    assert.ok(rms(tone) > 0.003 && rms(tone) < 0.01, `chunk ${chunk}: the quiet stretch, not the silence at the ends (${rms(tone)})`);
  }
  // Too short to have a window away from the ends: nothing.
  const short = new ToneFinder(rate, 1);
  short.push(new Float32Array(600));
  assert.equal(short.result(), undefined);
});

test("tone: the loop is shorter by its overlap and has no step where it wraps", () => {
  const random = noise(3);
  const samples = Float32Array.from({ length: 400 }, (_, i) => i / 400 + 0.001 * random()); // a ramp: the ends differ by ~1
  const loop = loopTone(samples, 1, 50);
  assert.equal(loop.length, 350);
  assert.ok(Math.abs(loop[0]! - loop[349]!) < 0.05, "the wrap from the last frame to the first is smooth");
  assert.deepEqual([...loop.subarray(50, 60)], [...samples.subarray(50, 60)]);
  assert.equal(loopTone(samples, 1, 0), samples);
});

test("inserter: with room tone the pause holds the tone, looped, and the audio crossfades into it", () => {
  const tone = Float32Array.from([0.1, 0.2, 0.3]);
  const hard = cutAll(new Inserter([{ at: 2, frames: 7 }, { at: 4, frames: 2 }], 1, 0, tone), Float32Array.from([1, 1, 1, 1]), 3);
  const close = (a: number[], b: number[]) => assert.deepEqual(a.map((x) => Math.round(x * 1000) / 1000), b);
  close([...hard], [1, 1, 0.1, 0.2, 0.3, 0.1, 0.2, 0.3, 0.1, 1, 1, 0.2, 0.3]);
  // With a fade the audio is never silent next to the pause: what the fade takes away, the tone fills in.
  const level = Float32Array.from({ length: 30 }, () => 0.2);
  const faded = cutAll(new Inserter([{ at: 15, frames: 10 }], 1, 5, Float32Array.from({ length: 8 }, () => 0.2)), level, 4);
  assert.equal(faded.length, 40);
  for (const x of faded) assert.ok(x >= 0.19, `no dip toward silence (${x})`);
});

test("loudness: reads loudnorm's report and turns it into a gain", () => {
  const report = 'size=N/A\n[Parsed_loudnorm_0 @ 0x1]\n{\n\t"input_i" : "-27.31",\n\t"input_tp" : "-9.02",\n\t"output_i" : "-24.1"\n}\n';
  assert.equal(measuredLoudness(report), -27.31);
  assert.equal(measuredLoudness('{ "input_i" : "-inf" }'), undefined, "silence has no loudness");
  assert.equal(measuredLoudness('{ "input_i" : "-70.00" }'), undefined);
  assert.equal(measuredLoudness("no report"), undefined);
  assert.equal(targetLoudness(2), -16);
  assert.equal(targetLoudness(1), -19);
  assert.ok(Math.abs(levelGain(-27.31, -16)! - 11.31) < 1e-9);
  assert.ok(Math.abs(levelGain(-12, -16)! + 4) < 1e-9, "loud audio is turned down");
  assert.equal(levelGain(-16.05, -16), undefined, "close enough is left alone");
  assert.equal(levelGain(-60, -16), 30, "the gain is capped");
  assert.equal(levelGain(undefined, -16), undefined);
});

/** Integrated loudness and sample peak of a file, measured by ffmpeg. */
function loudnessOf(path: string): { lufs: number; peak: number } {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", path, "-af", "loudnorm=print_format=json", "-f", "null", "-"]);
  const channels = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=channels", "-of", "csv=p=0", path]).toString().trim());
  let peak = 0;
  for (const x of decode(path, channels)) peak = Math.max(peak, Math.abs(x));
  return { lufs: measuredLoudness(result.stderr.toString())!, peak };
}

/** Speech-like test audio: bursts of a tone with pauses, over a steady bed of noise ("room tone"). */
function writeSpeechLike(path: string, seconds: number, rate: number, channels: number, level: number, bed: number) {
  const random = noise(11);
  const samples = new Float32Array(seconds * rate * channels);
  for (let i = 0; i < seconds * rate; i++) {
    const speaking = (i / rate) % 2 < 1.2; // 1.2 s of "voice", 0.8 s of pause
    for (let c = 0; c < channels; c++) {
      samples[i * channels + c] = bed * random() + (speaking ? level * Math.sin((2 * Math.PI * 220 * i) / rate) : 0);
    }
  }
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "f32le", "-ar", String(rate), "-ac", String(channels), "-i", "pipe:0", "-c:a", "pcm_s24le", path],
    { input: Buffer.from(samples.buffer) });
}

ffmpegTest("render: leveled output lands on the target loudness, mono and stereo, quiet and loud, without changing the length", async () => {
  const rate = 44100;
  for (const [channels, level] of [[1, 0.02], [2, 0.02], [1, 0.9]] as const) {
    const input = join(dir, `level-in-${channels}-${level}.wav`);
    writeSpeechLike(input, 12, rate, channels, level, 0.0005);
    const before = loudnessOf(input).lufs;
    const cuts = [{ start: 3.2, end: 4 }];
    for (const format of ["wav", "mp3"] as const) {
      const output = join(dir, `level-out-${channels}-${level}.${format}`);
      await renderFile(input, output, cuts, format, { loudness: targetLoudness });
      const after = loudnessOf(output);
      const target = targetLoudness(channels);
      assert.ok(Math.abs(after.lufs - target) <= 1, `${channels} ch at ${level}, ${format}: ${before} LUFS became ${after.lufs}, wanted ${target}`);
      assert.ok(after.peak <= 1, `no clipping (${after.peak})`);
      if (format === "wav") {
        const frames = decode(output, channels).length / channels;
        assert.ok(Math.abs(frames - (12 - 0.8) * rate) <= 2, `the limiter adds or drops no audio (${frames} frames)`);
      }
    }
  }
});

ffmpegTest("render: a pause added with room tone holds the recording's background, not silence, and the rest is unchanged", async () => {
  const rate = 44100;
  const input = join(dir, "tone-in.wav");
  const bed = 0.004;
  writeSpeechLike(input, 8, rate, 1, 0.3, bed);
  const inserts = [{ at: 5.5, duration: 2 }]; // inside the pause from 5.2 to 6 s
  const plain = join(dir, "tone-plain.wav");
  const filled = join(dir, "tone-filled.wav");
  await renderFile(input, plain, [], "wav", { inserts });
  await renderFile(input, filled, [], "wav", { inserts, roomTone: true });
  const a = decode(plain, 1);
  const b = decode(filled, 1);
  assert.equal(a.length, b.length);
  assert.ok(Math.abs(b.length / rate - 10) <= 2 / rate);
  const from = Math.round(5.6 * rate);
  const to = Math.round(7.4 * rate);
  assert.equal(rms(a, from, to), 0, "without room tone the pause is digital silence");
  const bedRms = rms(decode(input, 1), Math.round(5.25 * rate), Math.round(5.45 * rate));
  const ratio = rms(b, from, to) / bedRms;
  assert.ok(ratio > 0.7 && ratio < 1.4, `the pause is as loud as the room around it (${ratio.toFixed(2)}x)`);
  // No dip or bump at the edges of the pause: every 20 ms around them is near the bed's level.
  for (const edge of [5.5, 7.5]) {
    for (let k = -3; k < 3; k++) {
      const start = Math.round((edge + k * 0.02) * rate);
      const r = rms(b, start, start + Math.round(0.02 * rate)) / bedRms;
      assert.ok(r > 0.5 && r < 1.6, `level around ${edge}s stays even (${r.toFixed(2)}x at ${k})`);
    }
  }
  assert.ok(maxStep(b, 1) < CLICK, "no clicks");
  // Outside the pause and its fades the audio is the same as without room tone.
  for (const i of [1000, Math.round(3 * rate), Math.round(9 * rate)]) assert.equal(b[i], a[i]);
});

ffmpegTest("render: a broken input fails with ffmpeg's message", async () => {
  const input = join(dir, "broken.wav");
  writeFileSync(input, "not audio");
  await assert.rejects(renderFile(input, join(dir, "broken-out.mp3"), [], "mp3"));
});

// ---- The worker, against files on disk ----

function workerWorld(track: Track, objects: Record<string, string>) {
  const root = mkdtempSync(join(dir, "bucket-"));
  const path = (key: string) => join(root, key.replaceAll("/", "__"));
  for (const [key, file] of Object.entries(objects)) copyFileSync(file, path(key));
  const finished: TrackExport[] = [];
  const activities: { userId: string; action: string; id: string }[] = [];
  const deps: WorkerDeps = {
    tracks: {
      async get(userId, trackId) { return userId === track.userId && trackId === track.trackId ? track : undefined; },
      async finishExport(_track, result) { finished.push(result); return true; },
    },
    storage: {
      async download(key, to) { copyFileSync(path(key), to); },
      async upload(key, from) { copyFileSync(from, path(key)); },
      async getJson(key) { return JSON.parse(readFileSync(path(key), "utf8")); },
      async putText(key, text) { writeFileSync(path(key), text); },
    },
    activity: { async track(userId, action, id) { activities.push({ userId, action, id }); } },
  };
  return { deps, finished, path, activities };
}

ffmpegTest("worker: renders the edited audio and captions, and records READY", async () => {
  const audio = join(dir, "worker-in.flac");
  writeTones(audio, [300, 500, 700], 44100, 1, "flac");
  const words = join(dir, "words.json");
  writeFileSync(words, JSON.stringify({ words: [
    { text: "Keep", start: 0.2, end: 0.6, confidence: 1 }, { text: "this.", start: 0.7, end: 0.9, confidence: 1 },
    { text: "Cut", start: 1.1, end: 1.5, confidence: 1 }, { text: "Back", start: 2.1, end: 2.5, confidence: 1 },
  ] }));
  const cuts = [{ start: 1.1, end: 2.1 }];
  const exp: TrackExport = { exportId: "e1", status: "RUNNING", format: "mp3", source: "enhanced", startedAt: "2026-01-01T00:00:00Z",
    audioKey: "exports/u/t/e1.mp3", cutsDigest: "old" };
  const track: Track = { userId: "u", trackId: "t", filename: "a.wav", contentType: "audio/wav", status: "ENHANCED", rawKey: "raw/u/t/a.wav",
    enhancedKey: "enhanced/t.flac", createdAt: "", cuts, export: exp, transcriptStatus: "READY" };
  const { deps, finished, path } = workerWorld(track, { "enhanced/t.flac": audio, "transcripts/u/t/words.json": words });

  assert.equal(await runExport(deps, { userId: "u", trackId: "t", exportId: "e1" }, dir), "READY");
  assert.deepEqual(finished, [{ ...exp, status: "READY", captionsKey: "exports/u/t/e1.srt", cutsDigest: cutsDigest(cuts) }]);
  const seconds = decode(path("exports/u/t/e1.mp3"), 1).length / 44100;
  assert.ok(Math.abs(seconds - 2) < 0.03, `${seconds}s`);
  assert.equal(readFileSync(path("exports/u/t/e1.srt"), "utf8"),
    "1\n00:00:00,200 --> 00:00:00,900\nKeep this.\n\n2\n00:00:01,100 --> 00:00:01,800\nBack\n");
});

ffmpegTest("worker: renders added pauses, shifts the captions after them and records the edits' digest", async () => {
  const audio = join(dir, "worker-insert.flac");
  writeTones(audio, [300, 500, 700], 44100, 1, "flac");
  const words = join(dir, "words-insert.json");
  writeFileSync(words, JSON.stringify({ words: [
    { text: "First.", start: 0.2, end: 0.6 }, { text: "Second.", start: 1.4, end: 1.9 }, { text: "Third.", start: 2.2, end: 2.6 },
  ] }));
  const cuts = [{ start: 0.85, end: 1.15 }]; // the pause between First and Second, 0.8 s kept at 0.5 s
  const inserts = [{ at: 2.2, duration: 1 }]; // a second of silence before Third
  const exp: TrackExport = { exportId: "e4", status: "RUNNING", format: "wav", source: "raw", startedAt: "", audioKey: "exports/u/t/e4.wav", cutsDigest: "" };
  const track: Track = { userId: "u", trackId: "t", filename: "a.wav", contentType: "audio/wav", status: "UPLOADED", rawKey: "raw/u/t/a.flac",
    createdAt: "", cuts, inserts, export: exp, transcriptStatus: "READY" };
  const { deps, finished, path } = workerWorld(track, { "raw/u/t/a.flac": audio, "transcripts/u/t/words.json": words });
  assert.equal(await runExport(deps, { userId: "u", trackId: "t", exportId: "e4" }, dir), "READY");
  assert.equal(finished[0]?.cutsDigest, editsDigest(cuts, inserts));
  assert.notEqual(finished[0]?.cutsDigest, cutsDigest(cuts));
  const seconds = decode(path("exports/u/t/e4.wav"), 1).length / 44100;
  assert.ok(Math.abs(seconds - (3 - 0.3 + 1)) < 0.001, `${seconds}s`);
  assert.equal(readFileSync(path("exports/u/t/e4.srt"), "utf8"),
    "1\n00:00:00,200 --> 00:00:00,900\nFirst.\n\n2\n00:00:01,100 --> 00:00:01,800\nSecond.\n\n3\n00:00:02,900 --> 00:00:03,600\nThird.\n");
});

ffmpegTest("worker: no ready transcript means no captions; a missing source means FAILED; an old job does nothing", async () => {
  const audio = join(dir, "worker-raw.wav");
  writeTones(audio, [300], 44100, 1);
  const exp: TrackExport = { exportId: "e2", status: "RUNNING", format: "wav", source: "raw", startedAt: "", audioKey: "exports/u/t/e2.wav", cutsDigest: "" };
  const track: Track = { userId: "u", trackId: "t", filename: "a.wav", contentType: "audio/wav", status: "UPLOADING", rawKey: "raw/u/t/a.wav", createdAt: "", export: exp };

  const ok = workerWorld(track, { "raw/u/t/a.wav": audio });
  assert.equal(await runExport(ok.deps, { userId: "u", trackId: "t", exportId: "e2" }, dir), "READY");
  assert.equal(ok.finished[0]?.captionsKey, undefined);
  assert.equal(ok.finished[0]?.cutsDigest, cutsDigest([]));

  const missing = workerWorld(track, {});
  assert.equal(await runExport(missing.deps, { userId: "u", trackId: "t", exportId: "e2" }, dir), "FAILED");
  assert.equal(missing.finished[0]?.status, "FAILED");

  const old = workerWorld(track, { "raw/u/t/a.wav": audio });
  assert.equal(await runExport(old.deps, { userId: "u", trackId: "t", exportId: "e1" }, dir), undefined);
  assert.equal(old.finished.length, 0);
});

ffmpegTest("worker: reports the export once, with a stable id; an old or failed one reports nothing; a reporting failure changes nothing", async () => {
  const audio = join(dir, "worker-activity.wav");
  writeTones(audio, [300], 44100, 1);
  const exp: TrackExport = { exportId: "e3", status: "RUNNING", format: "wav", source: "raw", startedAt: "", audioKey: "exports/u/t/e3.wav", cutsDigest: "" };
  const track: Track = { userId: "u", trackId: "t", filename: "a.wav", contentType: "audio/wav", status: "UPLOADING", rawKey: "raw/u/t/a.wav", createdAt: "", export: exp };
  const job = { userId: "u", trackId: "t", exportId: "e3" };

  const ok = workerWorld(track, { "raw/u/t/a.wav": audio });
  assert.equal(await runExport(ok.deps, job, dir), "READY");
  assert.deepEqual(ok.activities, [{ userId: "u", action: "recording.exported", id: "audio-enhancer:recording.exported:t:e3" }]);

  const failed = workerWorld(track, {});
  assert.equal(await runExport(failed.deps, job, dir), "FAILED");
  assert.deepEqual(failed.activities, []);

  const replaced = workerWorld(track, { "raw/u/t/a.wav": audio });
  replaced.deps.tracks.finishExport = async () => false; // a newer export took the track over
  assert.equal(await runExport(replaced.deps, job, dir), "READY");
  assert.deepEqual(replaced.activities, []);

  const down = workerWorld(track, { "raw/u/t/a.wav": audio });
  down.deps.activity.track = async () => { throw new Error("EventBridge is down"); };
  assert.equal(await runExport(down.deps, job, dir), "READY");
  assert.deepEqual(down.finished.map((result) => result.status), ["READY"], "the export is still recorded READY, and only once");
});

// ---- Takes in place of passages (punch and roll) ----

/** Runs samples through takeStream in byte chunks that split frames and samples, as a pipe may. */
async function splice(takes: PlacedTake[], input: Float32Array, channels: number, fade: number): Promise<Float32Array> {
  const pcm = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  async function* chunks() { for (let i = 0; i < pcm.length; i += 1003) yield pcm.subarray(i, i + 1003); }
  const pieces: Buffer[] = [];
  for await (const piece of takeStream(takes, channels, fade)(chunks())) pieces.push(piece);
  const out = new Uint8Array(Buffer.concat(pieces)); // its own memory, aligned for floats
  return new Float32Array(out.buffer);
}
const pcmOf = (samples: Float32Array) => async function* () { yield Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength); };

test("takes: the stages write what the plan says, frame for frame, whatever the edit", async () => {
  const rate = 1000;
  const frames = 3000;
  const random = noise(5);
  const pick = (from: number, to: number) => from + Math.floor(((random() + 1) / 2) * (to - from));
  let passages = 0;
  for (let round = 0; round < 60; round++) {
    const channels = 1 + (round % 2);
    // Every frame of the recording holds its own number, and so does every frame of take k, from 10000 * (k + 1) on.
    const edges = [...new Set(Array.from({ length: pick(2, 12) }, () => pick(0, frames + 1)))].sort((a, b) => a - b);
    const cuts: Cut[] = [];
    const replacements: PlannedReplacement[] = [];
    for (let i = 0; i + 1 < edges.length; i += pick(1, 3)) {
      const range = { start: edges[i]! / rate, end: edges[i + 1]! / rate };
      if (random() < 0) { cuts.push(range); continue; }
      const length = pick(1, 900);
      const from = pick(0, length);
      replacements.push({ id: `r${i}`, takeId: String(replacements.length), takeDurationSeconds: length / rate, original: range,
        trim: { start: from / rate, end: pick(from + 1, length + 1) / rate } });
    }
    const inserts = [...new Set(Array.from({ length: pick(0, 6) }, () => (random() < 0 && edges.length ? edges[pick(0, edges.length)]! : pick(0, frames + 1))))]
      .sort((a, b) => a - b).map((at) => ({ at: at / rate, duration: pick(1, 200) / rate }));
    const plan = planReplacementRender({ durationSeconds: frames / rate, sampleRate: rate, format: "wav", source: "raw", cuts, inserts, replacements });
    assert.ok(plan.ok);
    passages += replacements.length;

    const numbered = (first: number, count: number) => Float32Array.from({ length: count * channels }, (_, i) => first + Math.floor(i / channels));
    const placed = placePlan(plan, rate, frames, (takeId, from, count) => pcmOf(numbered(10000 * (Number(takeId) + 1) + from, count))());
    const cut = cutAll(new Cutter(placed.cuts, rate, channels, 0, placed.filled), numbered(0, frames), 701, channels);
    const out = cutAll(new Inserter(placed.pauses, channels, 0), await splice(placed.takes, cut, channels, 0), 701, channels);

    const expected = plan.segments.flatMap((segment) => {
      const from = Math.round(segment.sourceStartSeconds * rate) + (segment.kind === "take" ? 10000 * (Number(segment.takeId) + 1) : 0);
      return [...(segment.kind === "silence" ? new Float32Array((segment.outputEndFrame - segment.outputStartFrame) * channels)
        : numbered(from, segment.outputEndFrame - segment.outputStartFrame))];
    });
    assert.equal(out.length, plan.outputFrames * channels, `round ${round}`);
    assert.deepEqual([...out], expected, `round ${round}`);
  }
  assert.ok(passages > 60, `${passages} passages tried`);
});

test("takes: each side of a join fades, a take over its own fades when they are longer, at its own level", async () => {
  const ones = (frames: number) => new Float32Array(frames).fill(1);
  const out = await splice([{ at: 100, frames: 200, gain: 0.5, fadeIn: 50, fadeOut: 0, open: pcmOf(ones(200)) }], ones(300), 1, 10);
  assert.equal(out.length, 500);
  const near = (frame: number, expected: number) => assert.ok(Math.abs(out[frame]! - expected) < 1e-6, `frame ${frame}: ${out[frame]}, expected ${expected}`);
  const up = (k: number, over: number) => Math.sin((Math.PI / 2) * (k + 0.5) / over);
  near(89, 1);
  for (let k = 0; k < 10; k++) {
    near(99 - k, up(k, 10)); // the recording fades out before the take
    near(299 - k, 0.5 * up(k, 10)); // no fade asked for at the take's end, so the one every join gets
    near(300 + k, up(k, 10)); // and the recording comes back in
  }
  for (let k = 0; k < 50; k++) near(100 + k, 0.5 * up(k, 50));
  near(200, 0.5);
  near(310, 1);

  // A take shorter than the two fades still plays in full, and takes in a row and at the very ends all do.
  const row = await splice([0, 0, 40].map((at) => ({ at, frames: 6, gain: 1, fadeIn: 0, fadeOut: 0, open: pcmOf(ones(6)) })), ones(40), 1, 10);
  assert.equal(row.length, 58);
  assert.ok(row[2]! > 0.8 && row[8]! > 0.8 && row[54]! > 0.8);
});

test("takes: nothing of a replaced passage is heard at its edges, where a cut would crossfade", () => {
  const input = new Float32Array(1000).fill(1).fill(9, 400, 600); // 9 in the passage
  const passage = { start: 0.4, end: 0.6 };
  const kept = (edit: { cuts: Cut[] } | { replacements: PlannedReplacement[] }) => {
    const plan = planReplacementRender({ durationSeconds: 1, sampleRate: 1000, format: "wav", source: "raw", ...edit });
    assert.ok(plan.ok);
    const { cuts, filled } = placePlan(plan, 1000, 1000, () => pcmOf(new Float32Array(0))());
    const out = cutAll(new Cutter(cuts, 1000, 1, 0.02, filled), input, 64);
    assert.equal(out.length, 800);
    return Math.max(...out);
  };
  assert.ok(kept({ cuts: [passage] }) > 1, "a crossfade reaches into the cut");
  assert.equal(kept({ replacements: [{ id: "r", takeId: "t", takeDurationSeconds: 1, original: passage, trim: { start: 0, end: 1 } }] }), 1);
});

ffmpegTest("render: takes play in place of their passages, at the planned length, in order and without clicks, as WAV and MP3", async () => {
  const input = join(dir, "takes-in.wav");
  const long = join(dir, "take-long.wav");
  const short = join(dir, "take-short.flac");
  writeTones(input, freqs, 44100, 1);
  writeTones(long, [900, 1100, 1300], 44100, 1);
  writeTones(short, [800], 44100, 1, "flac");
  const replacements: Replacement[] = [
    { id: "b", takeId: "short", original: { start: 4.2, end: 5.3 }, trim: { start: 0.1, end: 0.7 } }, // 0.5 s shorter
    { id: "a", takeId: "long", original: { start: 1, end: 2 }, trim: { start: 0.25, end: 2.75 } }, // 1.5 s longer
  ];
  const paths = { long, short };
  const files = replacements.map((r) => ({ ...r, path: paths[r.takeId as keyof typeof paths] }));
  const cuts = [{ start: 2.5, end: 3 }];
  const inserts = [{ at: 1, duration: 0.4 }, { at: 3.5, duration: 0.3 }];
  for (const format of ["wav", "mp3"] as const) {
    const output = join(dir, `takes-out.${format}`);
    const replaced = await renderFile(input, output, cuts, format, { inserts, replacements: files });
    assert.deepEqual(replaced.map((r) => r.id), ["a", "b"], "in the order they play");
    const plan = planReplacementRender({ durationSeconds: 6, sampleRate: 44100, format, source: "raw", cuts, inserts,
      replacements: replacements.map((r) => ({ ...r, takeDurationSeconds: r.takeId === "long" ? 3 : 1 })) });
    assert.ok(plan.ok);
    assert.equal(plan.outputDurationSeconds, 6 + 1.5 - 0.5 - 0.5 + 0.7);
    const samples = decode(output, 1);
    assert.ok(Math.abs(samples.length / 44100 - plan.outputDurationSeconds) <= plan.durationToleranceSeconds, `${format}: ${samples.length / 44100}s`);
    // 0-1 200 Hz | pause | take from 0.25: 900, 1100 from 2.15, 1300 from 3.15 | 400 from 3.9 | 500 from 4.4 | pause | 500 | 600 | take 800 | 250
    for (const [at, want] of [[0.5, 200], [1.6, 900], [2.6, 1100], [3.5, 1300], [4.1, 400], [4.6, 500], [5.3, 500], [5.75, 600], [6.1, 800], [6.8, 250]] as const) {
      const f = frequency(samples, 44100, 1, 0, at);
      assert.ok(Math.abs(f - want) <= want * 0.06 + 10, `${format} at ${at}s: ${f} Hz, expected ${want} Hz`);
    }
    if (format === "wav") {
      for (const pause of [1.05, 4.95]) assert.equal(rms(samples, Math.round(pause * 44100), Math.round((pause + 0.2) * 44100)), 0, `silent at ${pause}s`);
      assert.ok(maxStep(samples, 1) < 2 * CLICK, "no clicks (a take's 1300 Hz steps twice as far per sample as the recording's tones)");
    }
  }
});

ffmpegTest("render: a mono take in a stereo recording of another sample rate keeps its pitch and level, and has its gain and fades", async () => {
  const input = join(dir, "stereo-in.wav");
  const take = join(dir, "mono-take.wav");
  writeTones(input, freqs, 44100, 2);
  writeTones(take, [900, 900, 900], 48000, 1);
  const render = async (name: string, options: Partial<Replacement>) => {
    const output = join(dir, `${name}.wav`);
    await renderFile(input, output, [], "wav", { replacements: [{ id: "r", takeId: "t", original: { start: 2, end: 3 }, trim: { start: 0, end: 3 }, path: take, ...options }] });
    const samples = decode(output, 2);
    assert.equal(samples.length / 2, 8 * 44100);
    return samples;
  };
  const level = (samples: Float32Array, at: number) => rms(samples, 2 * Math.round(at * 44100), 2 * Math.round((at + 0.05) * 44100)) * Math.SQRT2;
  const plain = await render("mono-plain", {});
  for (const channel of [0, 1]) assert.ok(Math.abs(frequency(plain, 44100, 2, channel, 3.5) - 900) < 15, `channel ${channel}`);
  assert.ok(Math.abs(level(plain, 3.5) - 0.5) < 0.01, `as loud as it was recorded (${level(plain, 3.5)})`);
  assert.ok(Math.abs(level(plain, 1.5) - level(plain, 3.5)) < 0.01, "and as the recording around it");

  const shaped = await render("mono-shaped", { gainDb: -6, fadeInSeconds: 1, fadeOutSeconds: 99 }); // half of the take at most: 1.5 s
  const gain = 10 ** (-6 / 20);
  for (const [at, expected] of [[2.5, Math.sin(Math.PI / 4)], [3.2, 1], [4.25, Math.sin(Math.PI / 4)]] as const) {
    assert.ok(Math.abs(level(shaped, at) - 0.5 * gain * expected) < 0.012, `at ${at}s: ${level(shaped, at)}, expected ${0.5 * gain * expected}`);
  }
});

ffmpegTest("render: an edit to the very end of an MP3 or a take is not refused for the few milliseconds its header adds", async () => {
  const input = join(dir, "end-in.mp3");
  const take = join(dir, "end-take.wav");
  writeTones(input, [300, 500, 700], 44100, 1, "libmp3lame");
  writeTones(take, [900], 44100, 1);
  // Players go by the header of an MP3, which can say some 30 ms more than the file decodes to.
  const length = decode(input, 1).length / 44100;
  const replacement = { id: "r", takeId: "t", original: { start: 2, end: length + 0.03 }, trim: { start: 0, end: 1.03 }, path: take };
  const output = join(dir, "end-out.wav");
  const [replaced] = await renderFile(input, output, [], "wav", { replacements: [replacement] });
  assert.deepEqual([replaced!.original, replaced!.trim], [{ start: 2, end: length }, { start: 0, end: 1 }], "both end where their audio does");
  assert.equal(decode(output, 1).length, (2 + 1) * 44100);
  await assert.rejects(renderFile(input, output, [], "wav", { replacements: [{ ...replacement, original: { start: 2, end: length + 0.2 } }] }), RenderRefused);
});

// ---- The worker with takes ----

/** Silence with a tone where each word is, so what is said when can be found in the output. */
function writeWords(path: string, seconds: number, words: readonly { start: number; end: number; tone: number }[], rate: number, codec = "pcm_s24le") {
  const samples = new Float32Array(Math.round(seconds * rate));
  for (const { start, end, tone } of words) {
    for (let i = Math.round(start * rate); i < Math.round(end * rate); i++) samples[i] = 0.4 * Math.sin(2 * Math.PI * tone * (i / rate - start));
  }
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "f32le", "-ar", String(rate), "-ac", "1", "-i", "pipe:0", "-c:a", codec, path], { input: Buffer.from(samples.buffer) });
}

/** Where sound starts after at least 0.15 s of quiet, in seconds, and its pitch. */
function soundsIn(samples: Float32Array, rate: number): { at: number; tone: number }[] {
  const loud = 0.1 * samples.reduce((max, x) => Math.max(max, Math.abs(x)), 0);
  const found: { at: number; tone: number }[] = [];
  let last = -Infinity;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]!) < loud) continue;
    if (i - last > 0.15 * rate) found.push({ at: i / rate, tone: frequency(samples, rate, 1, 0, i / rate + 0.1) });
    last = i;
  }
  return found;
}

/** The limiter behind the leveling looks this far ahead, and unless ffmpeg makes up for it a leveled file plays everything that much later. */
const LIMITER_DELAY = 0.005;

const spoken = [
  { text: "One.", start: 0.5, end: 0.9, tone: 300 }, { text: "Two.", start: 1.4, end: 1.9, tone: 400 }, { text: "Three.", start: 2.4, end: 2.9, tone: 500 },
  { text: "Four.", start: 3.4, end: 3.9, tone: 600 }, { text: "Five.", start: 4.4, end: 4.9, tone: 700 },
];
/** "Two." said again, slower: the take's 0.25 to 1.75 s stands in for the recording's 1.3 to 2.1 s. */
const retake: Replacement = { id: "r1", takeId: "good", original: { start: 1.3, end: 2.1 }, trim: { start: 0.25, end: 1.75 }, gainDb: 2, fadeInSeconds: 0.05, fadeOutSeconds: 0.05 };

/** A recording of `spoken` and takes of its second word, each with an enhanced version 40 Hz higher to tell them apart. */
function punchedTrack(source: ExportSource, format: ExportFormat, changes: Partial<Track> = {}) {
  const objects: Record<string, string> = {};
  const store = (key: string, seconds: number, words: readonly { start: number; end: number; tone: number }[], codec?: string) => {
    const file = join(dir, key.replaceAll("/", "_"));
    if (!existsSync(file)) writeWords(file, seconds, words, codec ? 44100 : 48000, codec);
    objects[key] = file;
  };
  const higher = <T extends { tone: number }>(words: readonly T[]) => words.map((word) => ({ ...word, tone: word.tone + 40 }));
  store("raw/u/t/a.wav", 6, spoken);
  store("enhanced/t.flac", 6, higher(spoken), "flac");
  const takes: Take[] = [];
  for (const [takeId, tone] of [["good", 900], ["other", 1100]] as const) {
    const words = [{ start: 0.4375, end: 1.375, tone }];
    store(`raw/u/t/takes/${takeId}.wav`, 2, words);
    store(`enhanced/${takeId}.flac`, 2, higher(words), "flac");
    takes.push({ takeId, rawKey: `raw/u/t/takes/${takeId}.wav`, enhancedKey: `enhanced/${takeId}.flac`, duration: 2 });
  }
  const words = join(dir, "spoken.json");
  writeFileSync(words, JSON.stringify({ words: spoken.map(({ text, start, end }) => ({ text, start, end, confidence: 1 })) }));
  objects["transcripts/u/t/words.json"] = words;
  const exp: TrackExport = { exportId: "e5", status: "RUNNING", format, source, startedAt: "", audioKey: `exports/u/t/e5.${format}`, cutsDigest: "" };
  const track: Track = { userId: "u", trackId: "t", filename: "a.wav", contentType: "audio/wav", status: "ENHANCED", rawKey: "raw/u/t/a.wav", enhancedKey: "enhanced/t.flac",
    createdAt: "", transcriptStatus: "READY", export: exp, takes, replacements: [retake],
    cuts: [{ start: 3.3, end: 4.2 }], // "Four."
    inserts: [{ at: 1.5, duration: 3 }, { at: 4.4, duration: 0.7 }], // the first is inside the replaced passage, so it does not play
    ...changes };
  return { ...workerWorld(track, objects), track, objects, job: { userId: "u", trackId: "t", exportId: "e5" } };
}

for (const source of ["raw", "enhanced"] as const) {
  for (const format of ["wav", "mp3"] as const) {
    ffmpegTest(`worker: ${format} from the ${source} audio plays the selected take, and every caption starts with its word`, async () => {
      const { deps, finished, path, job, track } = punchedTrack(source, format);
      assert.equal(await runExport(deps, job, dir), "READY");
      assert.equal(finished[0]?.cutsDigest, trackDigest(track));
      assert.equal(finished[0]?.error, undefined);

      const plan = planReplacementRender({ durationSeconds: 6, sampleRate: 48000, format, source, cuts: track.cuts, inserts: track.inserts,
        replacements: [{ ...retake, takeDurationSeconds: 2 }] });
      assert.ok(plan.ok);
      const rate = source === "raw" ? 48000 : 44100;
      const samples = decode(path(track.export!.audioKey), 1);
      assert.ok(Math.abs(samples.length / rate - plan.outputDurationSeconds) <= plan.durationToleranceSeconds, `${samples.length / rate}s, planned ${plan.outputDurationSeconds}s`);

      const sounds = soundsIn(samples, rate);
      const tones = [300, 900, 500, 700].map((tone) => tone + (source === "enhanced" ? 40 : 0));
      assert.equal(sounds.length, tones.length, `heard ${JSON.stringify(sounds)}`);
      tones.forEach((tone, i) => assert.ok(Math.abs(sounds[i]!.tone - tone) <= 15, `sound ${i} is ${sounds[i]!.tone} Hz, expected ${tone} Hz`));

      const srt = readFileSync(path("exports/u/t/e5.srt"), "utf8");
      const cues = [...srt.matchAll(/(\d+):(\d+):(\d+),(\d+) --> .*\n(.*)/g)].map((m) => ({ at: Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000, text: m[5] }));
      assert.deepEqual(cues.map((cue) => cue.text), ["One.", "Two.", "Three.", "Five."]);
      // Captions are in whole milliseconds, and it takes a fraction of one for a tone to be heard as it starts.
      const slack = plan.durationToleranceSeconds + 0.002;
      cues.forEach((cue, i) => {
        const late = sounds[i]!.at - cue.at;
        assert.ok(late >= -slack && late <= LIMITER_DELAY + slack, `${cue.text} at ${cue.at}s is heard at ${sounds[i]!.at}s`);
      });
    });
  }
}

ffmpegTest("worker: another take, trim or level makes another export; a take nobody selected does not", async () => {
  const heard = async (changes: Partial<Track>) => {
    const { deps, finished, path, job } = punchedTrack("raw", "wav", changes);
    assert.equal(await runExport(deps, job, dir), "READY");
    const samples = decode(path("exports/u/t/e5.wav"), 1);
    return { digest: finished[0]!.cutsDigest, seconds: samples.length / 48000, tone: Math.round(soundsIn(samples, 48000)[1]!.tone / 100) * 100 };
  };
  const first = await heard({});
  assert.equal(first.tone, 900);
  const other = await heard({ replacements: [{ ...retake, takeId: "other" }] });
  assert.equal(other.tone, 1100);
  assert.equal(other.seconds, first.seconds);
  const trimmed = await heard({ replacements: [{ ...retake, trim: { start: 0.25, end: 1.5 } }] });
  assert.ok(Math.abs(first.seconds - trimmed.seconds - 0.25) < 1e-9);
  assert.equal(new Set([first.digest, other.digest, trimmed.digest, trackDigest({ replacements: [{ ...retake, gainDb: 3 }] } as Track)]).size, 4);

  const { track } = punchedTrack("raw", "wav");
  assert.equal(trackDigest({ ...track, takes: [...track.takes!, { takeId: "third", rawKey: "raw/u/t/takes/third.wav" }] }), first.digest);
  // A recording from before punch and roll has the digest its exports were made with.
  assert.equal(trackDigest({ ...track, takes: undefined, replacements: undefined }), editsDigest(track.cuts!, track.inserts!));
  assert.equal(trackDigest({ ...track, replacements: [] }), editsDigest(track.cuts!, track.inserts!));
});

ffmpegTest("worker: a take that cannot play fails the export with the reason, and nothing goes out with the old passage in it", async () => {
  const at = "replaced passage at 0:01";
  const cases: { name: string; source?: ExportSource; changes?: Partial<Track>; spoil?(objects: Record<string, string>): void; error: string }[] = [
    { name: "its audio is gone", spoil: (objects) => { delete objects["raw/u/t/takes/good.wav"]; }, error: `The take for the ${at} has no audio that can be used.` },
    { name: "its audio is not audio", spoil: (objects) => { objects["raw/u/t/takes/good.wav"] = objects["transcripts/u/t/words.json"]!; },
      error: `The take for the ${at} has no audio that can be used.` },
    { name: "it was never enhanced", source: "enhanced", changes: { takes: [{ takeId: "good", rawKey: "raw/u/t/takes/good.wav" }] },
      error: `The take for the ${at} has no enhanced audio that can be used.` },
    { name: "it was deleted", changes: { takes: [] }, error: `The take for the ${at} has no audio that can be used.` },
    { name: "none is selected", changes: { replacements: [{ ...retake, takeId: undefined }] }, error: `No take is selected for the ${at}.` },
    { name: "it is shorter than its trim", changes: { replacements: [{ ...retake, trim: { start: 0.25, end: 2.5 } }] },
      error: `The take for the ${at} does not have the part of it that was chosen.` },
    { name: "a cut reaches into its passage", changes: { cuts: [{ start: 2, end: 2.3 }] }, error: `A cut or another replacement overlaps the ${at}.` },
  ];
  for (const { name, source = "raw", changes, spoil, error } of cases) {
    const intact = punchedTrack(source, "mp3", changes);
    spoil?.(intact.objects);
    const { deps, finished, path, activities } = workerWorld(intact.track, intact.objects);
    assert.equal(await runExport(deps, intact.job, dir), "FAILED", name);
    assert.deepEqual(finished, [{ ...intact.track.export, status: "FAILED", error }], name);
    assert.equal(existsSync(path("exports/u/t/e5.mp3")), false, `${name}: no audio`);
    assert.equal(existsSync(path("exports/u/t/e5.srt")), false, `${name}: no captions`);
    assert.deepEqual(activities, [], name);
  }
  // A failure that is not about the edits has no reason to show: trying again may work.
  const { track, objects, job } = punchedTrack("raw", "mp3");
  delete objects["raw/u/t/a.wav"];
  const gone = workerWorld(track, objects);
  assert.equal(await runExport(gone.deps, job, dir), "FAILED");
  assert.equal(gone.finished[0]!.error, undefined);
});
