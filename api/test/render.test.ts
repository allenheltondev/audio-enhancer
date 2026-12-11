// Rendering tests. The Cutter is tested on plain arrays; renderFile and the worker run real ffmpeg
// (skipped when it is not installed) on generated tones, one frequency per second of audio, so the
// order of what was kept can be checked from the output itself.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Track, TrackExport } from "../src/app.js";
import { toEditedTime, cutsDigest, type Cut } from "../src/edits.js";
import { runExport, type WorkerDeps } from "../src/exporter.js";
import { Cutter, renderFile } from "../src/render.js";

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
function cutAll(cutter: Cutter, input: Float32Array, chunk: number, channels = 1): Float32Array {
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
