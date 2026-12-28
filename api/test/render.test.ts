// Rendering tests. The Cutter is tested on plain arrays; renderFile and the worker run real ffmpeg
// (skipped when it is not installed) on generated tones, one frequency per second of audio, so the
// order of what was kept can be checked from the output itself.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Track, TrackExport } from "../src/app.js";
import { toEditedTime, cutsDigest, editsDigest, type Cut, type Insert, type Replacement } from "../src/edits.js";
import { runExport, type WorkerDeps } from "../src/exporter.js";
import {
  Cutter, Inserter, RenderRefused, Splicer, ToneFinder, divide, ffmpegArgs, levelGain, loopTone, measuredLoudness, placeInserts, renderFile, targetLoudness,
  type Splice,
} from "../src/render.js";
import { planReplacementRender, type PlannedReplacement, type RenderPlan, type RenderSegment } from "../src/renderPlan.js";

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

// ---- Splicer on arrays ----

/** A splice that plays `take` (interleaved) for `replaced` frames from `at`, with no gain or fades and nothing either side unless given. */
const splice = (at: number, replaced: number, take: number[], rest: Partial<Splice> = {}, channels = 1): Splice => ({
  at, replaced, frames: take.length / channels, read: (from, frames) => Float32Array.from(take.slice(from * channels, (from + frames) * channels)),
  gain: 1, fadeIn: 0, fadeOut: 0, follows: false, leads: false, ...rest,
});
function spliceAll(splicer: Splicer, input: Float32Array, chunk: number, channels = 1): Float32Array {
  const parts: Float32Array[] = [];
  // Copied as they come: what push() passes through is a view of its input.
  for (let i = 0; i < input.length; i += chunk * channels) for (const part of splicer.push(input.subarray(i, i + chunk * channels))) parts.push(part.slice());
  for (const part of splicer.end()) parts.push(part.slice());
  return Float32Array.from(parts.flatMap((part) => [...part]));
}

test("splicer: takes play in place of exactly the frames they replace, whatever their length, in any chunk size", () => {
  const input = ramp(12);
  const cases: [string, Splice[], number[]][] = [
    ["none", [], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]],
    ["longer", [splice(3, 2, [90, 91, 92])], [0, 1, 2, 90, 91, 92, 5, 6, 7, 8, 9, 10, 11]],
    ["shorter", [splice(3, 6, [90])], [0, 1, 2, 90, 9, 10, 11]],
    ["at the start and at the end", [splice(0, 2, [90, 91, 92]), splice(10, 2, [80])], [90, 91, 92, 2, 3, 4, 5, 6, 7, 8, 9, 80]],
    ["one after the other", [splice(2, 3, [90, 91]), splice(5, 5, [80])], [0, 1, 90, 91, 80, 10, 11]],
    ["everything", [splice(0, 12, [90, 91])], [90, 91]],
    ["past the end", [splice(9, 9, [90, 91])], [0, 1, 2, 3, 4, 5, 6, 7, 8, 90, 91]],
  ];
  for (const [name, splices, expected] of cases) {
    for (const chunk of [1, 5, 12]) assert.deepEqual([...spliceAll(new Splicer(splices, 1, 0), input, chunk)], expected, `${name}, chunk ${chunk}`);
  }
  const stereo = spliceAll(new Splicer([splice(1, 1, [90, 91, 92, 93], {}, 2)], 2, 0), ramp(3, 2), 2, 2);
  assert.deepEqual([...stereo].map((x) => Math.round(x * 10) / 10), [0, 0.1, 90, 91, 92, 93, 2, 2.1], "channels stay interleaved");
});

test("splicer: a take longer than a block comes out whole, in blocks", () => {
  const take = Array.from({ length: 150_000 }, (_, i) => (i % 1000) / 1000);
  const blocks = [...new Splicer([splice(1, 1, take)], 1, 0).push(ramp(3))];
  assert.ok(blocks.length > 3 && blocks.every((block) => block.length <= 1 << 16), "never the whole take at once");
  const out = blocks.flatMap((block) => [...block]);
  assert.equal(out.length, 150_002);
  for (const i of [0, 65_535, 65_536, 149_999]) assert.ok(Math.abs(out[1 + i]! - take[i]!) < 1e-6, `frame ${i}`);
});

test("splicer: gain and fades shape the take, and each join with the recording is an equal-power crossfade", () => {
  // The recording is 1 up to what is replaced, 0.5 in it and 2 after it; the take is 1 throughout, at a gain of 3.
  const input = Float32Array.from({ length: 60 }, (_, i) => (i < 20 ? 1 : i < 40 ? 0.5 : 2));
  const up = (k: number, n: number) => Math.sin((Math.PI / 2) * (k + 0.5) / n);
  const down = (k: number, n: number) => Math.cos((Math.PI / 2) * (k + 0.5) / n);
  const take = Array<number>(30).fill(1);
  const close = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-6, `${what}: ${a}, expected ${b}`);

  const joined = spliceAll(new Splicer([splice(20, 20, take, { gain: 3, fadeIn: 10, follows: true, leads: true })], 1, 4), input, 7);
  assert.equal(joined.length, 70);
  assert.deepEqual([...joined.subarray(0, 20)], Array(20).fill(1), "the recording before it is untouched");
  assert.deepEqual([...joined.subarray(50)], Array(20).fill(2), "and after it");
  for (let k = 0; k < 10; k++) close(joined[20 + k]!, 3 * up(k, 10) + (k < 4 ? 0.5 * down(k, 4) : 0), `fade in, frame ${k}`);
  for (let k = 10; k < 26; k++) close(joined[20 + k]!, 3, `full level, frame ${k}`);
  for (let k = 0; k < 4; k++) close(joined[49 - k]!, 3 * up(k, 4) + 0.5 * down(k, 4), `join out, ${k} from the end`);

  // With no recording either side (a pause, another take, the end of the file) what was replaced is never heard.
  const alone = spliceAll(new Splicer([splice(20, 20, take)], 1, 4), input, 7);
  for (let k = 0; k < 4; k++) {
    close(alone[20 + k]!, up(k, 4), `alone, frame ${k}`);
    close(alone[49 - k]!, up(k, 4), `alone, ${k} from the end`);
  }
});

test("takes: for random edits, the three stages together put out what the plan says, frame by frame", () => {
  const rate = 1000;
  let seed = 35;
  const random = (below: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor((seed / 2 ** 32) * below); };
  const range = (start: number, end: number): Cut => ({ start: start / rate, end: end / rate });
  let took = 0;
  for (let round = 0; round < 300; round++) {
    // The recording is divided at random points; some of the parts are cut, and takes play in place of others.
    const length = 20 + random(80);
    const points = [...new Set([0, length, ...Array.from({ length: random(9) }, () => random(length))])].sort((a, b) => a - b);
    const cuts: Cut[] = [];
    const replacements: PlannedReplacement[] = [];
    for (const [i, from] of points.slice(0, -1).entries()) {
      const what = random(3);
      const start = random(9);
      if (what === 1) cuts.push(range(from, points[i + 1]!));
      if (what === 2) replacements.push({ id: `r${i}`, takeId: String(i), takeDurationSeconds: 1, original: range(from, points[i + 1]!), trim: range(start, start + 1 + random(40)) });
    }
    const inserts = Array.from({ length: random(5) }, () => ({ at: points[random(points.length)]! / rate, duration: (1 + random(9)) / rate }));
    const plan = planReplacementRender({ durationSeconds: length / rate, sampleRate: rate, format: "wav", source: "raw", cuts, inserts, replacements });
    assert.ok(plan.ok);

    // Each frame says where it is from: 1, 2, 3... in the recording, -1001, -1002... in take 1, and 0 in silence.
    const inTake = (takeId: string, frame: number) => -(Number(takeId) * 1000 + frame + 1);
    const stages = divide(plan, replacements.map((r) => Math.round(r.original.end * rate)), length, rate,
      (takeId, from, frames) => Float32Array.from({ length: frames }, (_, k) => inTake(takeId, from + k)));
    const cut = cutAll(new Cutter(stages.cuts, rate, 1, 0), Float32Array.from({ length }, (_, i) => i + 1), 7);
    const out = spliceAll(new Splicer(stages.splices, 1, 0), cutAll(new Inserter(stages.placed, 1, 0), cut, 5), 3);
    const expected = plan.segments.flatMap((s) => Array.from({ length: s.outputEndFrame - s.outputStartFrame }, (_, k) => {
      const frame = Math.round(s.sourceStartSeconds * rate) + k;
      return s.kind === "silence" ? 0 : s.kind === "take" ? inTake(s.takeId!, frame) : frame + 1;
    }));
    assert.deepEqual([...out], expected, `round ${round}`);
    took += replacements.length;
  }
  assert.ok(took > 300, `${took} takes`);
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

// ---- Takes ----

/** Checks every stretch of a decoded file against the plan it was rendered from: what plays there, and nowhere else. */
function assertPlan(samples: Float32Array, rate: number, channels: number, { segments }: RenderPlan, takes: Record<string, number>) {
  for (const segment of segments) {
    const { kind, outputStartSeconds: start, outputEndSeconds: end } = segment;
    const what = `${kind} at ${start.toFixed(3)}-${end.toFixed(3)}s`;
    if (kind === "silence") {
      const middle = samples.subarray(Math.round((start + 0.03) * rate) * channels, Math.round((end - 0.03) * rate) * channels);
      assert.ok(middle.length > 0 && middle.every((x) => Math.abs(x) < 0.001), `${what} is silent`);
      continue;
    }
    // Windows of 0.1 s, clear of the ends of the stretch and of where the recording's tone changes.
    let checked = 0;
    for (let at = start + 0.03; at + 0.13 <= end; at += 0.05) {
      const from = segment.sourceStartSeconds + at - start;
      if (kind === "source" && Math.floor(from - 0.02) !== Math.floor(from + 0.12)) continue;
      const tone: number = kind === "take" ? takes[segment.takeId!]! : freqs[Math.floor(from)]!;
      for (let c = 0; c < channels; c++) {
        const want: number = tone * (c === 1 && kind === "source" ? 1.5 : 1); // the takes are mono: the same on both sides
        const heard = frequency(samples, rate, channels, c, at);
        assert.ok(Math.abs(heard - want) <= want * 0.06 + 10, `${what}, channel ${c} at ${at.toFixed(3)}s: ${heard} Hz, expected ${want} Hz`);
      }
      checked++;
    }
    assert.ok(checked > 0, `${what} was checked`);
  }
}

for (const { format, rate, channels } of [
  { format: "wav", rate: 44100, channels: 1 }, { format: "wav", rate: 48000, channels: 2 },
  { format: "mp3", rate: 44100, channels: 1 }, { format: "mp3", rate: 48000, channels: 2 },
] as const) {
  ffmpegTest(`takes: ${format}, ${channels} channel(s) at ${rate} Hz: every stretch of the decoded file is what the plan says, where it says`, async () => {
    const input = join(dir, `takes-in-${rate}-${channels}.wav`);
    writeTones(input, freqs, rate, channels);
    // The recorder's takes are mono and at the microphone's rate, whatever the recording is.
    const long = join(dir, `take-long-${rate}-${channels}.wav`);
    const short = join(dir, `take-short-${rate}-${channels}.wav`);
    writeTones(long, [900, 900, 900], 48000, 1);
    writeTones(short, [1100], 32000, 1);
    const cuts = [{ start: 0.2123, end: 0.5377 }, { start: 4.1, end: 4.4447 }];
    const inserts: Insert[] = [{ at: 2.75, duration: 0.6 }, { at: 1.5, duration: 9 }, { at: 5.2, duration: 0.3 }];
    const replacements = [
      // Out of order, as they may be saved: one shorter than what it replaces, right before a cut; one longer, right before a pause.
      { id: "b", takeId: "short", file: short, original: { start: 3.3333, end: 4.1 }, trim: { start: 0.25, end: 0.7001 }, gainDb: 3, fadeOutSeconds: 0.02 },
      { id: "a", takeId: "long", file: long, original: { start: 1.2061, end: 2.75 }, trim: { start: 0.1, end: 2.6543 }, gainDb: -6, fadeInSeconds: 0.03 },
    ];
    const output = join(dir, `takes-out-${rate}-${channels}.${format}`);
    const plan = (await renderFile(input, output, cuts, format, { inserts, replacements }))!;

    assert.deepEqual(plan.segments.map((s) => s.takeId ?? s.kind), ["source", "source", "long", "silence", "source", "short", "source", "silence", "source"]);
    const samples = decode(output, channels);
    const seconds = samples.length / channels / rate;
    const expected = 6 - 0.3254 - 0.3447 - 1.5439 - 0.7667 + 2.5543 + 0.4501 + 0.9;
    assert.ok(Math.abs(plan.outputDurationSeconds - expected) < 0.0001, `planned ${plan.outputDurationSeconds}s, expected ${expected}s`);
    assert.ok(Math.abs(seconds - plan.outputDurationSeconds) <= plan.durationToleranceSeconds, `${seconds}s, planned ${plan.outputDurationSeconds}s`);
    if (format === "wav") assert.equal(samples.length / channels, plan.outputFrames, "a WAV is the plan to the sample");
    assertPlan(samples, rate, channels, plan, { long: 900, short: 1100 });

    // Each take at its own gain next to the recording, whose tones are as loud (LAME lowers all of an MP3 a little). A
    // mono take is no quieter in a stereo recording.
    const levelOf = ({ outputStartSeconds: from, outputEndSeconds: to }: RenderSegment) =>
      20 * Math.log10(rms(samples.subarray(Math.round((from + 0.05) * rate) * channels, Math.round((to - 0.05) * rate) * channels)));
    const recording = levelOf(plan.segments.find((s) => s.kind === "source" && s.outputEndSeconds - s.outputStartSeconds > 0.3)!);
    for (const [id, gainDb] of [["long", -6], ["short", 3]] as const) {
      const level = levelOf(plan.segments.find((s) => s.takeId === id)!) - recording;
      assert.ok(Math.abs(level - gainDb) < 0.2, `${id} plays at ${level.toFixed(2)} dB, expected ${gainDb} dB`);
    }
    if (format === "wav") assert.ok(maxStep(samples, channels) < 0.12, `no clicks at the joins (${maxStep(samples, channels)})`);
  });
}

ffmpegTest("takes: with the fades off, every sample in the file is the very one the edits ask for", async () => {
  const rate = 44100;
  const random = noise(23);
  /** Noise, so that no sample can pass for another, written as 24-bit PCM. */
  const write = (path: string, seconds: number) => {
    const samples = Float32Array.from({ length: Math.round(seconds * rate) }, () => Math.round(random() * 2 ** 22) / 2 ** 23);
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "f32le", "-ar", String(rate), "-ac", "1", "-i", "pipe:0", "-c:a", "pcm_s24le", path],
      { input: Buffer.from(samples.buffer) });
    return samples;
  };
  const [input, first, last, output] = ["in", "first", "last", "out"].map((name) => join(dir, `exact-${name}.wav`)) as [string, string, string, string];
  const recording = write(input, 7.0317);
  const takes = { first: write(first, 3.1), last: write(last, 1) };
  const part = (samples: Float32Array, from: number, to: number) => [...samples.subarray(Math.round(from * rate), Math.round(to * rate))];

  const plan = (await renderFile(input, output, [{ start: 5.0009, end: 5.5 }], "wav", {
    fadeSeconds: 0, inserts: [{ at: 4.0017, duration: 0.25 }],
    replacements: [
      { id: "1", takeId: "first", file: first, original: { start: 1.2345, end: 2.5678 }, trim: { start: 0.5005, end: 2.7111 } },
      { id: "2", takeId: "last", file: last, original: { start: 6.0123, end: 7.0317 }, trim: { start: 0.0333, end: 0.9 } },
    ],
  }))!;
  const expected = [
    ...part(recording, 0, 1.2345), ...part(takes.first, 0.5005, 2.7111), ...part(recording, 2.5678, 4.0017), ...Array<number>(Math.round(0.25 * rate)).fill(0),
    ...part(recording, 4.0017, 5.0009), ...part(recording, 5.5, 6.0123), ...part(takes.last, 0.0333, 0.9),
  ];
  const samples = decode(output, 1);
  assert.deepEqual([samples.length, plan.outputFrames], [expected.length, expected.length]);
  assert.equal(expected.findIndex((sample, i) => Math.abs(sample - samples[i]!) > 1e-6), -1, "the first sample that differs");
});

ffmpegTest("takes: they can start and end the recording, meet each other, and replace all of it", async () => {
  const rate = 44100;
  const input = join(dir, "takes-ends.flac");
  writeTones(input, freqs, rate, 1, "flac");
  const [a, b] = [join(dir, "take-a.wav"), join(dir, "take-b.wav")];
  writeTones(a, [900, 900], rate, 1);
  writeTones(b, [1100, 1100], rate, 1);
  const whole = { start: 0, end: 2 };
  for (const [name, replacements, order, seconds] of [
    ["start", [{ id: "1", takeId: "a", file: a, original: { start: 0, end: 0.5 }, trim: whole }], ["a", "source"], 7.5],
    ["end", [{ id: "1", takeId: "a", file: a, original: { start: 5.5, end: 6 }, trim: whole }], ["source", "a"], 7.5],
    ["meeting", [
      { id: "1", takeId: "a", file: a, original: { start: 1, end: 2 }, trim: whole },
      { id: "2", takeId: "b", file: b, original: { start: 2, end: 5 }, trim: whole },
    ], ["source", "a", "b", "source"], 6],
    ["the same take twice", [
      { id: "1", takeId: "a", file: a, original: { start: 1, end: 2 }, trim: { start: 0, end: 1 } },
      { id: "2", takeId: "a", file: a, original: { start: 4, end: 5 }, trim: { start: 1, end: 2 } },
    ], ["source", "a", "source", "a", "source"], 6],
    ["all of it", [{ id: "1", takeId: "a", file: a, original: { start: 0, end: 6 }, trim: whole }], ["a"], 2],
  ] as const) {
    const output = join(dir, "takes-ends.wav");
    const plan = (await renderFile(input, output, [], "wav", { replacements }))!;
    assert.deepEqual(plan.segments.map((s) => s.takeId ?? s.kind), order, name);
    const samples = decode(output, 1);
    assert.equal(samples.length, seconds * rate, name);
    assertPlan(samples, rate, 1, plan, { a: 900, b: 1100 });
    assert.ok(maxStep(samples, 1) < 0.12, `${name}: no clicks (${maxStep(samples, 1)})`);
  }
});

ffmpegTest("takes: a range to the end of a compressed file is good, though the file claims to last longer than it does", async () => {
  const [input, take] = [join(dir, "claims-in.mp3"), join(dir, "claims-take.mp3")];
  for (const [path, tones] of [[input, freqs], [take, [900, 900]]] as const) {
    writeTones(`${path}.wav`, [...tones], 44100, 1);
    execFileSync("ffmpeg", ["-v", "error", "-y", "-i", `${path}.wav`, "-c:a", "libmp3lame", "-b:a", "128k", path]);
  }
  const claimed = (path: string) => Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]).toString());
  assert.ok(claimed(input) > 6.01 && claimed(take) > 2.01, "what a browser would call their lengths");
  const output = join(dir, "claims-out.wav");
  const plan = (await renderFile(input, output, [], "wav", {
    replacements: [{ id: "1", takeId: "a", file: take, original: { start: 4, end: claimed(input) }, trim: { start: 0, end: claimed(take) } }],
  }))!;
  assert.equal(plan.outputFrames, 6 * 44100, "4 s of the recording and 2 s of the take");
  assert.equal(decode(output, 1).length, plan.outputFrames);
});

ffmpegTest("takes: a take turned up does not clip, even in a file that is not leveled", async () => {
  const [input, take, output] = [join(dir, "loud-in.wav"), join(dir, "loud-take.wav"), join(dir, "loud-out.wav")];
  writeTones(input, freqs, 44100, 1);
  writeTones(take, [900, 900], 44100, 1);
  await renderFile(input, output, [], "wav", { replacements: [{ id: "1", takeId: "a", file: take, original: { start: 1, end: 3 }, trim: { start: 0, end: 2 }, gainDb: 12 }] });
  const samples = decode(output, 1);
  assert.equal(samples.length, 6 * 44100);
  assert.ok(samples.every((x) => Math.abs(x) < 0.9), "held under the ceiling: 12 dB on a tone at 0.5 would be 2");
});

ffmpegTest("takes: what cannot be rendered is refused with a reason, before anything is written", async () => {
  const input = join(dir, "refused-in.wav");
  writeTones(input, freqs, 44100, 1);
  const take = join(dir, "refused-take.wav");
  writeTones(take, [900, 900], 44100, 1);
  const broken = join(dir, "refused-broken.wav");
  writeFileSync(broken, "not audio");
  const good = { id: "1", takeId: "a", file: take, original: { start: 2, end: 4 }, trim: { start: 0, end: 2 } };
  for (const [name, reason, replacements, cuts] of [
    ["no file", "failed-media", [{ ...good, file: undefined }], []],
    ["no take selected", "failed-media", [{ ...good, takeId: undefined }], []],
    ["not audio", "failed-media", [{ ...good, file: broken }], []],
    ["shorter than its trim", "failed-media", [{ ...good, trim: { start: 0.5, end: 2.5 } }], []],
    ["two for the same audio", "overlap", [good, { ...good, id: "2", original: { start: 3, end: 5 } }], []],
    ["a cut in it", "overlap", [good], [{ start: 3.5, end: 4.5 }]],
    ["past the end", "outside-recording", [{ ...good, original: { start: 5, end: 7 } }], []],
  ] as const) {
    const output = join(dir, "refused-out.wav");
    await assert.rejects(renderFile(input, output, cuts, "wav", { replacements }),
      (error) => error instanceof RenderRefused && error.reason === reason && error.message.length > 0, name);
    assert.ok(!existsSync(output), `${name}: no file`);
  }
});

ffmpegTest("takes: an edit without any renders the same bytes as if there were no such thing", async () => {
  const input = join(dir, "none-in.wav");
  writeTones(input, freqs, 44100, 2);
  const cuts = [{ start: 0.8123, end: 1.9377 }];
  const inserts = [{ at: 3.3333, duration: 0.7 }];
  const [before, now] = [join(dir, "none-before.wav"), join(dir, "none-now.wav")];
  assert.equal(await renderFile(input, before, cuts, "wav", { inserts, roomTone: true, loudness: targetLoudness }), undefined);
  assert.equal(await renderFile(input, now, cuts, "wav", { inserts, roomTone: true, loudness: targetLoudness, replacements: [], source: "raw" }), undefined);
  assert.ok(readFileSync(before).equals(readFileSync(now)));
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

/**
 * A recording of four words, the second replaced by a take that is half a second longer. The recording, the takes and
 * the enhanced version of each have their own tones, so the export shows which of them it was made from.
 */
function takeWorld(source: "raw" | "enhanced", format: "wav" | "mp3", change: Partial<Track> = {}, replacement: Partial<Replacement> = {}, missing: string[] = []) {
  const files: Record<string, string> = {};
  for (const [key, tones] of [["raw/u/t/a.flac", [300, 400, 500, 600]], ["enhanced/t.flac", [350, 450, 550, 650]], ["raw/u/t/takes/k1.wav", [1000, 1000]],
    ["enhanced/k1.flac", [1200, 1200]], ["raw/u/t/takes/k2.wav", [1400, 1400]], ["enhanced/k2.flac", [1600, 1600]]] as const) {
    const file = join(dir, `take-world-${key.replaceAll("/", "__")}`);
    if (!existsSync(file)) writeTones(file, [...tones], 44100, 1, key.endsWith(".flac") ? "flac" : "pcm_s16le");
    if (!missing.includes(key)) files[key] = file;
  }
  const words = join(dir, "take-world-words.json");
  const spoken = [["One.", 0.2, 0.6], ["Two.", 1.2, 1.6], ["Three.", 2.2, 2.6], ["Four.", 3.1, 3.5]] as const;
  writeFileSync(words, JSON.stringify({ words: spoken.map(([text, start, end]) => ({ text, start, end })) }));
  const exp: TrackExport = { exportId: "e5", status: "RUNNING", format, source, startedAt: "", audioKey: `exports/u/t/e5.${format}`, cutsDigest: "" };
  const track: Track = { userId: "u", trackId: "t", filename: "a.flac", contentType: "audio/flac", status: "ENHANCED", rawKey: "raw/u/t/a.flac",
    enhancedKey: "enhanced/t.flac", createdAt: "", export: exp, transcriptStatus: "READY",
    replacements: [{ id: "r1", takeId: "k1", original: { start: 1, end: 2 }, trim: { start: 0.25, end: 1.75 }, ...replacement }],
    takes: ["k1", "k2"].map((takeId) => ({ takeId, rawKey: `raw/u/t/takes/${takeId}.wav`, enhancedKey: `enhanced/${takeId}.flac`, duration: 2 })),
    ...change };
  const world = workerWorld(track, { ...files, "transcripts/u/t/words.json": words });
  return { ...world, track, run: () => runExport(world.deps, { userId: "u", trackId: "t", exportId: "e5" }, dir) };
}

for (const [source, format, recording, take] of [
  ["raw", "wav", [300, 500, 600], 1000], ["enhanced", "wav", [350, 550, 650], 1200], ["enhanced", "mp3", [350, 550, 650], 1200],
] as const) {
  ffmpegTest(`worker: an export of the ${source} recording as ${format} plays the ${source} take, and captions move with what follows it`, async () => {
    const { run, finished, path, track } = takeWorld(source, format);
    assert.equal(await run(), "READY");
    assert.equal(finished[0]?.cutsDigest, editsDigest([], [], track.replacements));
    assert.equal(finished[0]?.error, undefined);
    const samples = decode(path(`exports/u/t/e5.${format}`), 1);
    const seconds = samples.length / 44100;
    assert.ok(Math.abs(seconds - 4.5) <= (format === "mp3" ? 0.05 : 1 / 44100), `${seconds}s: 4 s, less the 1 s replaced, plus 1.5 s of the take`);
    const [one, three, four] = recording;
    for (const [at, tone] of [[0.5, one], [1.05, take], [1.7, take], [2.35, take], [2.6, three], [3.3, three], [3.7, four], [4.3, four]] as const) {
      const heard = frequency(samples, 44100, 1, 0, at);
      assert.ok(Math.abs(heard - tone) <= tone * 0.04, `${heard} Hz at ${at}s, expected ${tone} Hz`);
    }
    assert.equal(readFileSync(path("exports/u/t/e5.srt"), "utf8"), "1\n00:00:00,200 --> 00:00:00,900\nOne.\n\n"
      + "2\n00:00:02,700 --> 00:00:03,400\nThree.\n\n3\n00:00:03,600 --> 00:00:04,300\nFour.\n", "Two. was replaced; the words after it are half a second later");
  });
}

ffmpegTest("worker: selecting another take, or changing how it plays, makes a different export", async () => {
  const digests = new Set<string>();
  for (const [replacement, tone] of [
    [{}, 1000], [{ takeId: "k2" }, 1400], [{ takeId: "k2", trim: { start: 0, end: 1.5 } }, 1400], [{ takeId: "k2", gainDb: -3 }, 1400],
    [{ takeId: "k2", fadeInSeconds: 0.2 }, 1400],
  ] as const) {
    const { run, finished, path } = takeWorld("raw", "wav", {}, replacement);
    assert.equal(await run(), "READY");
    digests.add(finished[0]!.cutsDigest);
    const heard = frequency(decode(path("exports/u/t/e5.wav"), 1), 44100, 1, 0, 1.7);
    assert.ok(Math.abs(heard - tone) <= tone * 0.04, `${JSON.stringify(replacement)}: ${heard} Hz, expected ${tone} Hz`);
  }
  assert.equal(digests.size, 5);
});

ffmpegTest("worker: a take that cannot be played fails the export with the reason, and nothing is stored", async () => {
  const broken = join(dir, "broken-take.wav");
  writeFileSync(broken, "not audio");
  const k1 = { takeId: "k1", rawKey: "raw/u/t/takes/k1.wav", duration: 2 };
  for (const [name, source, change, replacement, missing, message] of [
    ["not enhanced", "enhanced", { takes: [k1] }, {}, [], /take for 0:01\.0 to 0:02\.0 has no enhanced audio/],
    ["its audio is gone", "raw", {}, {}, ["raw/u/t/takes/k1.wav"], /take for 0:01\.0 to 0:02\.0 is missing or cannot be played/],
    ["not on the track", "raw", { takes: undefined }, {}, [], /missing or cannot be played/],
    ["none selected", "raw", {}, { takeId: undefined }, [], /missing or cannot be played/],
    ["not audio", "raw", { takes: [{ ...k1, rawKey: "raw/u/t/takes/broken.wav" }] }, {}, [], /missing or cannot be played/],
    ["shorter than its trim", "raw", {}, { trim: { start: 1, end: 3 } }, [], /not inside the take, which is 0:02\.0 long/],
    ["under a cut", "raw", { cuts: [{ start: 1.5, end: 2.5 }] }, {}, [], /cut overlaps/],
  ] as const) {
    const { run, finished, path, activities } = takeWorld(source, "wav", change as Partial<Track>, replacement, [...missing]);
    copyFileSync(broken, path("raw/u/t/takes/broken.wav"));
    assert.equal(await run(), "FAILED", name);
    assert.deepEqual(finished.map((result) => result.status), ["FAILED"], name);
    assert.match(finished[0]!.error!, message, name);
    assert.ok(!existsSync(path("exports/u/t/e5.wav")) && !existsSync(path("exports/u/t/e5.srt")), `${name}: no file`);
    assert.deepEqual(activities, [], name);
  }
  // A failure that is not about the edits says nothing: trying again may well work.
  const gone = takeWorld("raw", "wav", {}, {}, ["raw/u/t/a.flac"]);
  assert.equal(await gone.run(), "FAILED");
  assert.equal(gone.finished[0]?.error, undefined);
});

ffmpegTest("worker: a recording from before there were takes exports as it did", async () => {
  const cuts = [{ start: 1, end: 2 }];
  for (const change of [{ replacements: undefined, takes: undefined }, { replacements: [], takes: [] }]) {
    const { run, finished, path } = takeWorld("raw", "wav", { cuts, ...change });
    assert.equal(await run(), "READY");
    assert.equal(finished[0]?.cutsDigest, cutsDigest(cuts), "the fingerprint exports made back then have");
    assert.equal(decode(path("exports/u/t/e5.wav"), 1).length, 3 * 44100);
    assert.equal(readFileSync(path("exports/u/t/e5.srt"), "utf8"), "1\n00:00:00,200 --> 00:00:00,900\nOne.\n\n"
      + "2\n00:00:01,200 --> 00:00:01,900\nThree.\n\n3\n00:00:02,100 --> 00:00:02,800\nFour.\n");
  }
});

/** Words as bursts of a tone each, over a faint bed of noise: where each one starts can be measured in the audio. */
function writeWords(path: string, words: { start: number; end: number; tone: number }[], seconds: number, rate: number) {
  const random = noise(5);
  const samples = Float32Array.from({ length: seconds * rate }, () => 0.0003 * random());
  for (const { start, end, tone } of words) {
    for (let i = Math.round(start * rate); i < end * rate; i++) {
      const edge = Math.min(1, (i / rate - start) / 0.002, (end - i / rate) / 0.002);
      samples[i]! += 0.4 * edge * Math.sin((2 * Math.PI * tone * i) / rate);
    }
  }
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "f32le", "-ar", String(rate), "-ac", "1", "-i", "pipe:0", "-c:a", "pcm_s24le", path],
    { input: Buffer.from(samples.buffer) });
}

for (const format of ["wav", "mp3"] as const) {
  ffmpegTest(`worker: in the decoded ${format}, every caption starts with its word, around a cut, an added pause and a take`, async () => {
    const rate = 44100;
    const words = [["One.", 0.5, 0.9, 400], ["Two.", 1.3, 1.7, 500], ["Three.", 2.6, 3.0, 600], ["Four.", 3.4, 3.8, 700], ["Five.", 4.9, 5.3, 800], ["Six.", 6.1, 6.5, 900]] as const;
    const audio = join(dir, "aligned-in.wav");
    writeWords(audio, words.map(([, start, end, tone]) => ({ start, end, tone })), 7, rate);
    const take = join(dir, "aligned-take.wav");
    writeWords(take, [{ start: 0.4, end: 2.1, tone: 1500 }], 3, 48000);
    const transcript = join(dir, "aligned-words.json");
    writeFileSync(transcript, JSON.stringify({ words: words.map(([text, start, end]) => ({ text, start, end })) }));
    const { run, path } = takeWorld("raw", format, {
      cuts: [{ start: 0.1111, end: 0.3777 }, { start: 5.4, end: 5.9 }], inserts: [{ at: 3.4, duration: 0.7 }],
      takes: [{ takeId: "k1", rawKey: "raw/u/t/takes/aligned.wav" }],
    }, { original: { start: 1.2, end: 2.3 }, trim: { start: 0.35, end: 2.15 } });
    copyFileSync(audio, path("raw/u/t/a.flac"));
    copyFileSync(take, path("raw/u/t/takes/aligned.wav"));
    copyFileSync(transcript, path("transcripts/u/t/words.json"));
    assert.equal(await run(), "READY");

    const samples = decode(path(`exports/u/t/e5.${format}`), 1);
    const cues = [...readFileSync(path("exports/u/t/e5.srt"), "utf8").matchAll(/\d\d:\d\d:(\d\d),(\d{3}) --> .*\n(.*)\n/g)]
      .map(([, s, ms, text]) => ({ start: Number(s) + Number(ms) / 1000, text }));
    assert.deepEqual(cues.map((cue) => cue.text), ["One.", "Three.", "Four.", "Five.", "Six."]);
    // The caption is to the millisecond and the leveling's limiter looks 5 ms ahead; an MP3's frames smear a start a little more.
    const tolerance = format === "mp3" ? 0.05 : 0.01;
    for (const { start, text } of cues) {
      const tone = words.find((word) => word[0] === text)![3];
      let onset = start - 0.15;
      while (rms(samples, Math.round(onset * rate), Math.round((onset + 0.002) * rate)) < 0.05 && onset < start + 0.15) onset += 0.001;
      assert.ok(Math.abs(onset - start) <= tolerance, `${text} is heard at ${onset.toFixed(3)}s and captioned at ${start}s`);
      const heard = frequency(samples, rate, 1, 0, start + 0.1);
      assert.ok(Math.abs(heard - tone) <= tone * 0.04, `${text} is ${heard} Hz, expected ${tone} Hz`);
    }
  });
}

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
