// Re-recorded passages in exports: the stages that put takes in, on plain arrays, then real ffmpeg (skipped when
// it is not installed) and the worker. The plan itself is tested in web/src/punchroll/renderPlan.test.ts.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { digestOf, type ExportFormat, type ExportSource, type Track, type TrackExport } from "../src/app.js";
import { cutsDigest, type Cut, type Insert } from "../src/edits.js";
import { runExport, type WorkerDeps } from "../src/exporter.js";
import { Cutter, Inserter, Splicer, cutFrames, decodeTake, layOut, measureRecording, placeInserts, renderFile, renderPlan, targetLoudness,
  type DecodedTake, type Layout, type ReadTake, type Splice } from "../src/render.js";
import { planReplacementRender, type RenderPlan, type RenderPlanInput, type Replacement } from "../src/renderPlan.js";

const passage = (original: [number, number], trim: [number, number], more: Partial<Replacement> = {}): Replacement => ({
  id: "r1", takeId: "t1", takeDurationSeconds: 60, original: { start: original[0], end: original[1] }, trim: { start: trim[0], end: trim[1] }, ...more,
});
function planned(input: Partial<RenderPlanInput> & { durationSeconds: number; sampleRate: number }): RenderPlan {
  const plan = planReplacementRender({ format: "wav", source: "raw", ...input });
  assert.ok(plan.ok, plan.ok ? "" : plan.message);
  return plan;
}
/** Deterministic random numbers in [0, 1). */
function random(seed: number) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
}

// ---- The stages on arrays ----

function concat(parts: Float32Array[]): Float32Array {
  const all = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { all.set(p, o); o += p.length; }
  return all;
}
/** Feeds `input` to the splicer in chunks of `chunk` frames. */
function spliceAll(splicer: Splicer, input: Float32Array, chunk: number, channels = 1): Float32Array {
  const parts: Float32Array[] = [];
  for (let i = 0; i < input.length; i += chunk * channels) parts.push(...splicer.push(input.subarray(i, i + chunk * channels)));
  return concat([...parts, ...splicer.end()]);
}
/** All stages, as render() chains them. */
function stagesOn(input: Float32Array, layout: Layout, sampleRate: number, read: ReadTake, fadeFrames = 0, channels = 1): Float32Array {
  const spliced = spliceAll(new Splicer(layout.splices, channels, fadeFrames, read), input, 4096, channels);
  const cutter = new Cutter(layout.cuts, sampleRate, channels, fadeFrames / sampleRate);
  const inserter = new Inserter(layout.inserts, channels, Math.floor(fadeFrames / 2));
  return concat([inserter.push(cutter.push(spliced)), inserter.push(cutter.end()), inserter.end()]);
}

const splice = (start: number, end: number, frames: number, more: Partial<Splice["takes"][number]> = {}): Splice =>
  ({ start, end, takes: [{ takeId: "t", from: 0, frames, gain: 1, fadeIn: 0, fadeOut: 0, afterRecording: true, beforeRecording: true, ...more }] });
/** A take whose frame k is 100 + k. */
const counting: ReadTake = (_take, from, frames) => Float32Array.from({ length: frames }, (_, k) => 100 + from + k);
const ramp = (frames: number) => Float32Array.from({ length: frames }, (_, i) => i);

test("splicer: the take goes in where the passage was, longer or shorter, in any chunk size", () => {
  for (const chunk of [1, 3, 7, 12]) {
    assert.deepEqual([...spliceAll(new Splicer([splice(3, 5, 4, { from: 10 })], 1, 0, counting), ramp(8), chunk)], [0, 1, 2, 110, 111, 112, 113, 5, 6, 7], `chunk ${chunk}`);
    // At the very start, two takes in one gap, one that replaces nothing, and one the recording ends in.
    const splices = [splice(0, 2, 1), { start: 4, end: 6, takes: [...splice(0, 0, 1, { from: 20 }).takes, ...splice(0, 0, 2, { from: 30 }).takes] }, splice(7, 7, 1, { from: 40 }), splice(9, 14, 2, { from: 50 })];
    assert.deepEqual([...spliceAll(new Splicer(splices, 1, 0, counting), ramp(10), chunk)], [100, 2, 3, 120, 130, 131, 6, 140, 7, 8, 150, 151], `chunk ${chunk}`);
  }
  const stereo: ReadTake = (_take, _from, frames) => Float32Array.from({ length: frames * 2 }, (_, i) => (i % 2 ? -1 : 1));
  const input = Float32Array.from({ length: 12 }, (_, i) => (i % 2 ? -1 : 1) * (10 + (i >> 1)));
  assert.deepEqual([...spliceAll(new Splicer([splice(2, 4, 1)], 2, 0, stereo), input, 5, 2)], [10, -10, 11, -11, 1, -1, 14, -14, 15, -15], "channels stay interleaved");
});

test("splicer: crossfades with the recording inside the take, and touches nothing outside the passage", () => {
  const replaced = (i: number) => (i - 40) / 20; // the passage, frames 40-60: every frame of it is different
  const input = Float32Array.from({ length: 100 }, (_, i) => (i < 40 ? 1 : i < 60 ? replaced(i) : 2));
  const level: ReadTake = (_take, _from, frames) => new Float32Array(frames).fill(3);
  const out = spliceAll(new Splicer([splice(40, 60, 30, { gain: 0.5, fadeIn: 10, fadeOut: 20 })], 1, 10, level), input, 7);
  assert.equal(out.length, 110);
  assert.deepEqual([...out.subarray(0, 40)], Array(40).fill(1));
  assert.deepEqual([...out.subarray(70)], Array(40).fill(2));
  for (let k = 0; k < 30; k++) {
    const rise = (n: number, of: number) => Math.sin((Math.PI / 2) * (n + 0.5) / of);
    const fall = (n: number, of: number) => Math.cos((Math.PI / 2) * (n + 0.5) / of);
    // The recording goes on from frame 40 for 10 frames, and comes back over the 10 up to frame 60, however long the take's own fades are.
    const expected = 3 * 0.5 * (k < 10 ? rise(k, 10) : 1) * (k >= 10 ? rise(29 - k, 20) : 1)
      + (k < 10 ? replaced(40 + k) * fall(k, 10) : 0) + (k >= 20 ? replaced(30 + k) * fall(29 - k, 10) : 0);
    assert.ok(Math.abs(out[40 + k]! - expected) < 1e-6, `frame ${k} of the take: ${out[40 + k]}, expected ${expected}`);
  }
  // Next to a pause, another take or the end of the file there is nothing to crossfade with: the take fades from and to silence.
  const alone = spliceAll(new Splicer([splice(40, 60, 30, { fadeIn: 10, fadeOut: 10, afterRecording: false, beforeRecording: false })], 1, 10, level), input, 100);
  assert.ok(alone[40]! < 0.3 && alone[69]! < 0.3);
  // The next passage starts with a clean slate: this one is past the end of the recording, where nothing plays under it.
  const late = spliceAll(new Splicer([splice(40, 60, 5), splice(100, 100, 4, { fadeIn: 2, fadeOut: 2 })], 1, 10, level), input, 100);
  assert.ok(Math.abs(late.at(-1)! - 3 * Math.sin(Math.PI / 8)) < 1e-6);
});

/** Edits at arbitrary times, not overlapping but often touching, all through `seconds` of recording. */
function randomEdits(seed: number, seconds: number) {
  const next = random(seed);
  const ms = (time: number) => Math.round(time * 1000) / 1000;
  const cuts: Cut[] = [];
  const inserts: Insert[] = [];
  const replacements: Replacement[] = [];
  for (let from = 0; from < seconds;) {
    const to = Math.min(seconds, ms(from + 0.02 + next() * 0.8));
    const kind = next();
    if (kind < 0.3) cuts.push({ start: from, end: to });
    else if (kind < 0.55) {
      const trim = ms(next() * 3);
      replacements.push(passage([from, to], [trim, ms(trim + 0.02 + next())], { id: `r${replacements.length}`, takeId: `t${replacements.length}` }));
    }
    if (next() < 0.35) inserts.push({ at: next() < 0.5 ? to : ms(from + next() * (to - from)), duration: ms(0.1 + next()) });
    from = to;
  }
  return { cuts, inserts: inserts.sort((a, b) => a.at - b.at), replacements };
}

test("layout: every frame of the output is the one the plan asks for, for any edits and sample rate", () => {
  let seen = { takes: 0, silences: 0, source: 0 };
  for (const sampleRate of [8000, 11025, 44100]) {
    for (let seed = 1; seed <= 30; seed++) {
      const frames = Math.round(7.3457 * sampleRate);
      const { cuts, inserts, replacements } = randomEdits(seed * 7919, frames / sampleRate - (seed % 3) * 0.4);
      const plan = planned({ durationSeconds: frames / sampleRate, sampleRate, cuts, inserts, replacements });
      // The recording's frame i is i + 1, take k's frame j is -(k * 200000 + j + 1), and silence is 0.
      const read: ReadTake = (takeId, from, count) => Float32Array.from({ length: count }, (_, j) => -(Number(takeId.slice(1)) * 200_000 + from + j + 1));
      const out = stagesOn(Float32Array.from({ length: frames }, (_, i) => i + 1), layOut(plan, { sampleRate, frames }, 0), sampleRate, read);
      const what = `${sampleRate} Hz, seed ${seed}`;
      assert.ok(Math.abs(out.length - plan.outputFrames) <= 1, `${what}: ${out.length} frames, planned ${plan.outputFrames}`);
      assert.ok(Math.abs(out.length / sampleRate - plan.outputDurationSeconds) <= plan.durationToleranceSeconds, `${what}: within the tolerance`);
      plan.segments.forEach((segment, n) => {
        // Only where the recording stops for a pause may the two be a frame off; the pause makes up for it.
        const start = segment.outputStartFrame + (segment.kind === "silence" ? 1 : 0);
        const end = Math.min(out.length, segment.outputEndFrame - (plan.segments[n + 1]?.kind === "silence" ? 1 : 0));
        const played = out.subarray(start, end);
        const where = `${what}, segment ${n} (${segment.kind})`;
        if (segment.kind === "silence") { assert.ok(played.every((x) => x === 0), where); seen.silences++; return; }
        const step = segment.kind === "take" ? -1 : 1;
        assert.ok(played.every((x, k) => k === 0 || x - played[k - 1]! === step), `${where}: one frame after the other`);
        const first = Math.round(segment.sourceStartSeconds * sampleRate);
        if (segment.kind === "take") { assert.equal(played[0], -(Number(segment.takeId!.slice(1)) * 200_000 + first + 1), where); seen.takes++; return; }
        if (played.length) assert.ok(Math.abs(played[0]! - 1 - first) <= 1, `${where}: starts at frame ${played[0]! - 1} of the recording, planned ${first}`);
        seen.source++;
      });
    }
  }
  assert.ok(Math.min(seen.takes, seen.silences, seen.source) > 300, JSON.stringify(seen));
});

test("layout: without re-recorded passages the plan cuts and pauses where exports always have", () => {
  for (let seed = 1; seed <= 100; seed++) {
    const sampleRate = 44100;
    const { cuts, inserts } = randomEdits(seed * 104729, 12);
    // Exports merge cuts that touch, and with them a pause in between; the editor plays that pause. Leave those out here.
    const apart = cuts.filter((cut, i) => cuts[i - 1]?.end !== cut.start);
    const pauses = inserts.filter((insert, i) => inserts[i - 1]?.at !== insert.at);
    const layout = layOut(planned({ durationSeconds: 12, sampleRate, cuts: apart, inserts: pauses }), { sampleRate, frames: 12 * sampleRate }, 441);
    assert.deepEqual(layout.splices, []);
    const before = { cuts: cutFrames(apart, sampleRate), inserts: placeInserts(apart, pauses, sampleRate) };
    const now = cutFrames(layout.cuts, sampleRate);
    assert.equal(now.length, before.cuts.length, `seed ${seed}`);
    now.forEach(([start, end], i) => {
      assert.ok(Math.abs(start - before.cuts[i]![0]) <= 1, `seed ${seed}: cut ${i} starts at ${start}, was ${before.cuts[i]![0]}`);
      if (end < 12 * sampleRate) assert.ok(Math.abs(end - before.cuts[i]![1]) <= 1, `seed ${seed}: cut ${i} ends at ${end}, was ${before.cuts[i]![1]}`);
    });
    assert.equal(layout.inserts.length, before.inserts.length, `seed ${seed}`);
  }
});

// ---- Real ffmpeg ----

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
const ffmpegTest = (name: string, fn: () => Promise<void>) => test(name, { skip: !hasFfmpeg && "ffmpeg is not installed" }, fn);
const dir = mkdtempSync(join(tmpdir(), "replacements-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const CODECS: Record<string, string[]> = { wav: ["-c:a", "pcm_s24le"], flac: ["-c:a", "flac"], webm: ["-c:a", "libopus", "-b:a", "128k"], m4a: ["-c:a", "aac", "-b:a", "192k"], mp3: ["-c:a", "libmp3lame", "-b:a", "192k"] };
/** Writes `seconds` of audio, the same in every channel, in the format its name says. */
function writeAudio(name: string, seconds: number, rate: number, channels: number, sample: (time: number) => number): string {
  const frames = Math.round(seconds * rate);
  const samples = new Float32Array(frames * channels);
  for (let i = 0; i < frames; i++) samples.fill(sample(i / rate), i * channels, (i + 1) * channels);
  const file = join(dir, name);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "f32le", "-ar", String(rate), "-ac", String(channels), "-i", "pipe:0", ...CODECS[name.split(".").pop()!]!, file],
    { input: Buffer.from(samples.buffer) });
  return file;
}
function decode(file: string, channels: number, rate?: number): Float32Array {
  const out = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-f", "f32le", "-ac", String(channels), ...(rate ? ["-ar", String(rate)] : []), "pipe:1"], { maxBuffer: 1 << 30 });
  return new Float32Array(out.buffer, out.byteOffset, out.byteLength / 4);
}
/** Another tone every second, so what is heard says where in the audio it is from. */
const tones = (hz: number[]) => (time: number) => 0.4 * Math.sin(2 * Math.PI * hz[Math.min(hz.length - 1, Math.floor(time))]! * time);
/** The tone heard in one channel over 80 ms from `time`, in Hz. */
function heard(samples: Float32Array, rate: number, channels: number, time: number, channel = 0): number {
  let crossings = 0;
  for (let i = Math.round(time * rate) + 1; i < Math.round((time + 0.08) * rate); i++) {
    if ((samples[(i - 1) * channels + channel]! < 0) !== (samples[i * channels + channel]! < 0)) crossings++;
  }
  return crossings / 2 / 0.08;
}
const rms = (samples: Float32Array, rate: number, channels: number, from: number, to: number, channel = 0) => {
  let sum = 0;
  const [first, last] = [Math.round(from * rate), Math.round(to * rate)];
  for (let i = first; i < last; i++) sum += samples[i * channels + channel]! ** 2;
  return Math.sqrt(sum / (last - first));
};
const near = (actual: number, expected: number, tolerance: number, what: string) => assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual}, expected ${expected} (within ${tolerance})`);

/** Renders edits with renderPlan as the worker does, without the leveling, so samples can be compared. */
async function renderEdits(input: string, takeFiles: Record<string, string>, edits: Partial<RenderPlanInput>, format: ExportFormat, fadeSeconds?: number) {
  const recording = await measureRecording(input);
  const decoded = new Map<string, DecodedTake>();
  for (const [takeId, file] of Object.entries(takeFiles)) decoded.set(takeId, await decodeTake(file, `${file}.${recording.sampleRate}.${recording.channels}.pcm`, 60, recording));
  const plan = planned({ durationSeconds: recording.frames / recording.sampleRate, sampleRate: recording.sampleRate, channels: recording.channels, format, ...edits });
  const output = join(dir, `rendered-${Math.random().toString(36).slice(2)}.${format}`);
  await renderPlan(input, output, plan, recording, decoded, { fadeSeconds });
  return { plan, recording, output, samples: decode(output, recording.channels, recording.sampleRate) };
}

ffmpegTest("render: a WAV is the plan to the sample: the recording around the takes untouched, the takes in their place", async () => {
  // Times that fall between samples, a longer and a shorter take, a cut, a pause, and a passage that runs to the end.
  const edits = {
    cuts: [{ start: 0.5123, end: 0.9877 }], inserts: [{ at: 4.3331, duration: 0.2503 }],
    replacements: [passage([1.2345, 2.1111], [0.3337, 2.0001], { gainDb: -6, fadeInSeconds: 0.03, fadeOutSeconds: 0.05 }),
      passage([3.0007, 3.9001], [1.5009, 1.9], { id: "r2", takeId: "t2" }), passage([5.2, 6], [0.1, 0.7003], { id: "r3" })],
  };
  for (const { name, rate, channels } of [{ name: "enhanced.flac", rate: 44100, channels: 1 }, { name: "original.wav", rate: 48000, channels: 2 }]) {
    const input = writeAudio(name, 6, rate, channels, tones([200, 260, 320, 380, 440, 500]));
    const takes = { t1: writeAudio(`t1-${rate}.wav`, 2.5, rate, channels, tones([700, 760, 820])), t2: writeAudio(`t2-${rate}.wav`, 2, rate, channels, tones([600, 650])) };
    const { plan, samples } = await renderEdits(input, takes, edits, "wav");
    near(samples.length / channels / rate, plan.outputDurationSeconds, plan.durationToleranceSeconds, `${name}: length`);
    near(plan.outputDurationSeconds, 6 - 0.4754 + 0.2503 + (1.6664 - 0.8766) + (0.3991 - 0.8994) + (0.6003 - 0.8), 1e-6, `${name}: planned length`);

    const media = { source: decode(input, channels), t1: decode(takes.t1, channels), t2: decode(takes.t2, channels) };
    const margin = Math.round(0.055 * rate); // past any fade
    for (const segment of plan.segments) {
      const from = media[(segment.takeId ?? "source") as keyof typeof media];
      const first = Math.round(segment.sourceStartSeconds * rate);
      let difference = 0;
      for (let k = margin; k < segment.outputEndFrame - segment.outputStartFrame - margin; k++) {
        const expected = segment.kind === "silence" ? 0 : from[(first + k) * channels]! * segment.gain;
        difference = Math.max(difference, Math.abs(samples[(segment.outputStartFrame + k) * channels]! - expected));
      }
      // One sample off would be 0.01 or more at these frequencies.
      assert.ok(difference < 1e-5, `${name}: ${segment.kind} at ${segment.outputStartSeconds}s differs by ${difference}`);
    }
    // The takes' first and last moments, where they are crossfaded with the recording, have no clicks. Without fades there are.
    const step = (audio: Float32Array) => { let max = 0; for (let i = channels; i < audio.length; i++) max = Math.max(max, Math.abs(audio[i]! - audio[i - channels]!)); return max; };
    const hard = await renderEdits(input, takes, { ...edits, replacements: edits.replacements.map((r) => ({ ...r, fadeInSeconds: 0, fadeOutSeconds: 0 })) }, "wav", 0);
    assert.ok(step(samples) < 0.1 && step(hard.samples) > 0.2, `${name}: largest steps ${step(samples)} and, with hard joins, ${step(hard.samples)}`);
  }
});

ffmpegTest("render: an MP3 has the planned length and order within what the codec pads", async () => {
  const input = writeAudio("mp3-source.flac", 5, 44100, 1, tones([200, 300, 400, 500, 600]));
  const takes = { t1: writeAudio("mp3-take.wav", 3, 44100, 1, tones([700, 800, 900])) };
  const { plan, samples } = await renderEdits(input, takes, { cuts: [{ start: 4, end: 4.5 }], replacements: [passage([1, 2], [0.5, 2.5])] }, "mp3");
  assert.equal(plan.durationToleranceSeconds, 0.05);
  near(samples.length / 44100, 5 - 0.5 + 1, plan.durationToleranceSeconds, "length");
  // Recording 0-1, take 0.5-2.5, recording 2-4 and 4.5-5.
  for (const [time, hz] of [[0.4, 200], [1.2, 700], [2, 800], [2.7, 900], [3.4, 400], [4.4, 500], [5.2, 600]] as const) near(heard(samples, 44100, 1, time), hz, 15, `at ${time}s`);
});

ffmpegTest("render: a take keeps its level and its times in another format, sample rate and number of channels", async () => {
  const seconds = 2;
  const sound = tones([500, 600]);
  for (const [takeName, takeRate, takeChannels] of [["mono.webm", 48000, 1], ["stereo.webm", 48000, 2], ["mono.m4a", 44100, 1], ["mono.wav", 16000, 1], ["stereo.mp3", 48000, 2]] as const) {
    const take = writeAudio(`levels-${takeName}`, seconds, takeRate, takeChannels, sound);
    for (const channels of [1, 2]) {
      const input = writeAudio(`levels-${channels}.wav`, 3, 44100, channels, tones([200, 300, 400]));
      const { samples, plan } = await renderEdits(input, { t1: take }, { replacements: [passage([1, 2], [0.5, 1.5])] }, "wav");
      const what = `${takeName} in ${channels} channel(s)`;
      assert.equal(samples.length / channels, plan.outputFrames, what);
      for (let c = 0; c < channels; c++) {
        near(rms(samples, 44100, channels, 1.1, 1.9, c), 0.4 / Math.SQRT2, 0.01, `${what}: level`); // the same as the recording's
        near(heard(samples, 44100, channels, 1.3, c), 500, 15, `${what}: before the take's tone changes`);
        near(heard(samples, 44100, channels, 1.6, c), 600, 15, `${what}: after it`);
      }
    }
  }
});

// ---- The worker ----

/** Runs an export of `track` against files on disk. `objects` are the bucket's files; `trouble` is what S3 answers for one it cannot give. */
async function exportTrack(edits: Partial<Track>, format: ExportFormat, source: ExportSource, objects: Record<string, string>, words?: unknown[], trouble = "NoSuchKey") {
  const root = mkdtempSync(join(dir, "bucket-"));
  const at = (key: string) => join(root, key.replaceAll("/", "__"));
  for (const [key, file] of Object.entries(objects)) copyFileSync(file, at(key));
  if (words) writeFileSync(at("transcripts/u/t/words.json"), JSON.stringify({ words }));
  const running: TrackExport = { exportId: "e", status: "RUNNING", format, source, startedAt: "", audioKey: `exports/u/t/e.${format}`, cutsDigest: "" };
  const track: Track = { userId: "u", trackId: "t", filename: "a.wav", contentType: "audio/wav", status: "ENHANCED", rawKey: "raw/u/t/a.wav", enhancedKey: "enhanced/t.flac",
    createdAt: "", transcriptStatus: words ? "READY" : "NONE", export: running, ...edits };
  const downloads: string[] = [];
  let result: TrackExport | undefined;
  const deps: WorkerDeps = {
    tracks: { async get() { return track; }, async finishExport(_track, finished) { result = finished; return true; } },
    storage: {
      async download(key, to) {
        downloads.push(key);
        if (!existsSync(at(key))) throw Object.assign(new Error(`No ${key}`), { name: trouble });
        copyFileSync(at(key), to);
      },
      async upload(key, from) { copyFileSync(from, at(key)); },
      async getJson(key) { return JSON.parse(readFileSync(at(key), "utf8")); },
      async putText(key, text) { writeFileSync(at(key), text); },
    },
    activity: { async track() {} },
  };
  const status = await runExport(deps, { userId: "u", trackId: "t", exportId: "e" }, dir);
  assert.equal(status, result?.status);
  const captions = at("exports/u/t/e.srt");
  return { track, result: result!, downloads, audio: at(running.audioKey), captions: existsSync(captions) ? readFileSync(captions, "utf8") : undefined };
}
let made: Record<string, string> | undefined;
/** A stereo recording, its enhanced version, and two takes as browsers record them. Every second of each has its own tone. */
const bucket = () => (made ??= {
  "raw/u/t/a.wav": writeAudio("worker-raw.wav", 6, 48000, 2, tones([200, 250, 300, 350, 400, 450])),
  "enhanced/t.flac": writeAudio("worker-enhanced.flac", 6, 44100, 1, tones([500, 550, 600, 650, 700, 750])),
  "takes/u/t/t1": writeAudio("worker-t1.webm", 3, 48000, 1, tones([850, 900, 950])),
  "takes/u/t/t2": writeAudio("worker-t2.m4a", 3, 48000, 1, tones([1050, 1100, 1150])),
});

ffmpegTest("worker: exports re-recorded passages from the original and the enhanced audio, as WAV and MP3", async () => {
  const objects = bucket();
  const edits: Partial<Track> = { cuts: [{ start: 0.2, end: 0.7 }], inserts: [{ at: 5, duration: 0.5 }], replacements: [passage([2, 3], [0.5, 2.5], { takeDurationSeconds: 3 })] };
  for (const source of ["raw", "enhanced"] as const) {
    for (const format of ["wav", "mp3"] as const) {
      const what = `${format} from ${source}`;
      const { track, result, audio } = await exportTrack(edits, format, source, objects);
      assert.deepEqual([result.status, result.error, result.cutsDigest], ["READY", undefined, digestOf(track)], what);
      const [rate, channels] = source === "raw" ? [48000, 2] : [44100, 1];
      const samples = decode(audio, channels, rate);
      near(samples.length / channels / rate, 6 - 0.5 + 0.5 + 1, format === "mp3" ? 0.05 : 1 / rate, `${what}: length`);
      // Recording 0.7-2 at 0.2, take 0.5-2.5 at 1.5, recording 3-5 at 3.5, the pause at 5.5, recording 5-6 at 6.
      const recorded = source === "raw" ? [250, 350, 400, 450] : [550, 650, 700, 750];
      for (const [time, hz] of [[1, recorded[0]!], [1.7, 850], [2.4, 900], [3.2, 950], [4, recorded[1]!], [5, recorded[2]!], [6.4, recorded[3]!]] as const) {
        for (let c = 0; c < channels; c++) near(heard(samples, rate, channels, time, c), hz, 15, `${what}, channel ${c}, at ${time}s`);
      }
    }
  }
});

ffmpegTest("worker: another take, trim, gain or fade changes the export and its digest", async () => {
  const objects = bucket();
  const run = async (more: Partial<Replacement>) => {
    const { track, result, audio } = await exportTrack({ replacements: [passage([2, 4], [0.5, 2.5], { takeDurationSeconds: 3, ...more })] }, "wav", "enhanced", objects);
    assert.deepEqual([result.status, result.error, result.cutsDigest], ["READY", undefined, digestOf(track)]);
    const samples = decode(audio, 1);
    const recorded = rms(samples, 44100, 1, 0.2, 1.8);
    return { digest: result.cutsDigest, seconds: samples.length / 44100, start: heard(samples, 44100, 1, 2.2), level: rms(samples, 44100, 1, 2.6, 3.4) / recorded, opening: rms(samples, 44100, 1, 2.02, 2.1) / recorded };
  };
  const first = await run({});
  near(first.start, 850, 15, "the take");
  near(first.level, 1, 0.05, "at the level it was recorded");
  near(first.opening, 1, 0.1, "right from its start");
  const [take, trim, gain, fade] = [await run({ takeId: "t2" }), await run({ trim: { start: 1.5, end: 3 } }), await run({ gainDb: -12 }), await run({ fadeInSeconds: 0.5 })];
  near(take.start, 1050, 15, "another take");
  near(trim.start, 900, 15, "another part of the take");
  near(trim.seconds, 6 - 2 + 1.5, 1 / 44100, "and its length");
  near(gain.level, 10 ** (-12 / 20), 0.02, "12 dB down");
  assert.ok(fade.opening < 0.3, `fading in over half a second: ${fade.opening}`);
  near(fade.level, 1, 0.1, "and up to level after it");
  assert.equal(new Set([first, take, trim, gain, fade].map(({ digest }) => digest)).size, 5, "each is another export");
});

ffmpegTest("worker: captions are timed to where the audio is, before, in and after a re-recorded passage", async () => {
  // Every word is a beep, so where it is heard can be measured in the file and compared with its caption.
  const beeps = (times: [number, number][]) => (time: number) => (times.some(([start, end]) => time >= start && time < end) ? 0.4 * Math.sin(2 * Math.PI * 440 * time) : 0);
  const said = { One: [0.3, 0.6], Cut: [0.9, 1.2], Two: [1.5, 1.8], Flub: [2.2, 2.6], Three: [3.4, 3.7], Four: [4.6, 5] } as Record<string, [number, number]>;
  const again = { Fixed: [0.4, 0.7], Now: [1.7, 1.9], Stray: [2.4, 2.6] } as Record<string, [number, number]>;
  const listed = (words: Record<string, [number, number]>) => Object.entries(words).map(([text, [start, end]]) => ({ text: `${text}.`, start, end }));
  const objects = {
    "enhanced/t.flac": writeAudio("captions.flac", 5.5, 44100, 1, beeps(Object.values(said))),
    "takes/u/t/t1": writeAudio("captions-take.wav", 3, 48000, 1, beeps(Object.values(again))),
  };
  const edits: Partial<Track> = {
    cuts: [{ start: 0.9, end: 1.5 }], inserts: [{ at: 4.6, duration: 0.7 }],
    replacements: [passage([2.1, 2.9], [0.3, 2.1], { takeDurationSeconds: 3, fadeInSeconds: 0.05, takeWords: listed(again) })],
  };
  for (const format of ["wav", "mp3"] as const) {
    const { result, audio, captions } = await exportTrack(edits, format, "enhanced", objects, listed(said));
    assert.equal(result.captionsKey, "exports/u/t/e.srt");
    const cues = captions!.trim().split("\n\n").map((cue) => {
      const [, times, text] = cue.split("\n");
      const [start, end] = times!.split(" --> ").map((time) => { const [h, m, s] = time.replace(",", ".").split(":").map(Number); return h! * 3600 + m! * 60 + s!; });
      return { text, start: start!, end: end! };
    });
    assert.deepEqual(cues.map((cue) => cue.text), ["One.", "Two.", "Fixed.", "Now.", "Three.", "Four."], "the flub and what was cut are gone, and what is outside the trim never comes in");
    const samples = decode(audio, 1, 44100);
    const onsets: number[] = [];
    for (let i = 0, quietSince = -1; i < samples.length; i++) {
      if (Math.abs(samples[i]!) < 0.05) continue;
      if (i - quietSince > 0.1 * 44100) onsets.push(i / 44100);
      quietSince = i;
    }
    assert.equal(onsets.length, cues.length, `${format}: ${onsets.map((time) => time.toFixed(3)).join(", ")}`);
    // WAV: the limiter that levels the export holds the audio back 5 ms. MP3: what the codec may shift.
    cues.forEach((cue, i) => near(cue.start, onsets[i]!, format === "mp3" ? 0.05 : 0.008, `${format}: "${cue.text}"`));
    // 0.3 | -0.6 cut -> 0.9 | the take from 1.5: 0.4-0.3 and 1.7-0.3 in | +1.0 for the longer take | +0.7 for the pause.
    [0.3, 0.9, 1.6, 2.9, 3.8, 5.7].forEach((time, i) => near(cues[i]!.start, time, 0.0011, `caption ${i + 1}`));
  }
});

ffmpegTest("worker: a take that cannot be played fails the export with the reason, and nothing goes out", async () => {
  const objects = bucket();
  const broken = join(dir, "broken.webm");
  writeFileSync(broken, "not audio");
  const replacements = [passage([2, 3], [0.5, 2.5], { takeDurationSeconds: 3 })];
  const { "takes/u/t/t1": good, ...withoutTake } = objects;
  for (const [what, files, edits, message] of [
    ["missing", withoutTake, {}, /^The passage re-recorded at 0:02\.0 has no take that can be played\. Record it again/],
    ["not audio", { ...objects, "takes/u/t/t1": broken }, {}, /has no take that can be played/],
    ["shorter than it was said to be", objects, { replacements: [passage([2, 3], [0.5, 4], { takeDurationSeconds: 5 })] }, /plays its take from 0:00\.5 to 0:04\.0, but the take is 0:03\.0 long/],
    ["under a cut", objects, { cuts: [{ start: 2.5, end: 3.5 }] }, /overlaps the cut from 0:02\.5 to 0:03\.5/],
    ["past the end", objects, { replacements: [passage([5, 7], [0, 1])] }, /outside the recording, which ends at 0:06\.0/],
  ] as [string, Record<string, string>, Partial<Track>, RegExp][]) {
    const { result, audio, captions } = await exportTrack({ replacements, ...edits }, "mp3", "enhanced", files, [{ text: "Hi", start: 0, end: 1 }]);
    assert.equal(result.status, "FAILED", what);
    assert.match(result.error ?? "", message, what);
    assert.ok(!existsSync(audio) && captions === undefined && result.captionsKey === undefined, `${what}: nothing was written`);
  }
  // The take is there again: the same edits export.
  assert.equal((await exportTrack({ replacements }, "mp3", "enhanced", { ...withoutTake, "takes/u/t/t1": good! })).result.status, "READY");
  // Without access to list the bucket, that is how S3 says a take is not there.
  assert.match((await exportTrack({ replacements }, "mp3", "enhanced", withoutTake, undefined, "AccessDenied")).result.error ?? "", /has no take/);
  // S3 having trouble is no reason to record again, and neither is a lost recording: those just fail, as exports always have.
  for (const files of [withoutTake, { "takes/u/t/t1": good! }]) {
    const { result } = await exportTrack({ replacements }, "mp3", "enhanced", files, undefined, "SlowDown");
    assert.deepEqual([result.status, "error" in result], ["FAILED", false]);
  }
});

ffmpegTest("worker: a trim or a passage that runs over the end by what a codec pads ends there", async () => {
  const { result, audio } = await exportTrack({ replacements: [passage([5, 6.04], [1, 3.06], { takeDurationSeconds: 3.06 })] }, "wav", "enhanced", bucket());
  assert.deepEqual([result.status, result.error], ["READY", undefined]);
  const samples = decode(audio, 1);
  near(samples.length / 44100, 5 + 2, 1 / 44100, "length");
  near(heard(samples, 44100, 1, 5.2), 900, 15, "the take");
  near(rms(samples, 44100, 1, 6.9, 6.98), rms(samples, 44100, 1, 6.4, 6.6), 0.01, "to its last moment"); // no hole where it ends
});

ffmpegTest("worker: a recording with nothing re-recorded is exported as before, and no take is looked for", async () => {
  const objects = bucket();
  const edits = { cuts: [{ start: 0.9, end: 1.4 }], inserts: [{ at: 3, duration: 0.5 }] };
  for (const replacements of [undefined, []]) {
    const { result, audio, downloads } = await exportTrack({ ...edits, replacements }, "wav", "enhanced", objects);
    assert.deepEqual(downloads, ["enhanced/t.flac"]);
    assert.equal(result.status, "READY");
    const expected = join(dir, "as-before.wav");
    await renderFile(objects["enhanced/t.flac"]!, expected, edits.cuts, "wav", { inserts: edits.inserts, roomTone: true, loudness: targetLoudness });
    assert.ok(readFileSync(audio).equals(readFileSync(expected)), "byte for byte");
  }
  const plain = await exportTrack({ cuts: edits.cuts }, "wav", "enhanced", objects);
  assert.equal(plain.result.cutsDigest, cutsDigest(edits.cuts), "the digest exports have always had");
});
