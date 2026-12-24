// Labeled audio for testing inspection detectors: synthetic "speech" (a tone per word over faint room
// tone) with a clipped stretch, a dropout and a noisy stretch at known places, plus a transcript and
// edits. Everything follows from the seed, sample rate and duration. Pure: no React, no DOM. Unit tested
// in fixtures.test.ts.
//
// `detectorInput` is all a detector may see; `groundTruth` is only for scoring it. The transcript and
// edits are drawn without looking at where the defects are, so they give nothing away.
//
// Times are drawn in whole milliseconds, independently of the sample rate, so one seed and duration puts
// the same words, edits and defects at the same times at every rate.
import type { Cut, Insert, Word } from "../api/types";
import { toPcm16, wavHeader } from "../recorder/wav";
import { cutsFromDeleted, editsDigest } from "../transcript/cuts";
import type { Finding, FindingCategory, FindingSeverity } from "./finding";

export interface FixtureOptions {
  /** Any safe integer. */
  seed: number;
  /** Whole Hz, 8000 to 192000. */
  sampleRate?: number;
  /** 1 to 3600. */
  durationSeconds?: number;
}

export interface LabeledFixture {
  detectorInput: {
    /** 16-bit mono PCM. */
    wav: Uint8Array;
    sampleRate: number;
    transcript: { words: Word[] };
    edits: { cuts: Cut[]; inserts: Insert[] };
  };
  groundTruth: {
    seed: number;
    sampleRate: number;
    durationSeconds: number;
    /** In time order, none overlapping. */
    defects: Finding[];
    /** Stretches with no defect in them. */
    cleanIntervals: { startSeconds: number; endSeconds: number }[];
  };
}

type DefectCategory = Extract<FindingCategory, "clipping" | "silence" | "noise">;

const SEVERITY: Record<DefectCategory, FindingSeverity> = { clipping: "high", silence: "medium", noise: "medium" };
const VOCABULARY = ["the", "sound", "of", "a", "quiet", "room", "helps", "every", "voice", "carry", "clearly", "today"];
/** Kept between a defect and the clean stretches either side, so rounding to samples cannot make them touch. */
const GUARD_MS = 10;
const LONGEST_DEFECT_MS = 1500;

/** Seeded uniform numbers in [0, 1): mulberry32. `stream` separates independent sequences of one seed. */
function random(seed: number, stream: number): () => number {
  let state = (seed >>> 0) ^ Math.imul(Math.floor(seed / 2 ** 32), 0x85ebca6b) ^ Math.imul(stream, 0x9e3779b9);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** An integer from `from` to `to`, both included. */
const between = (next: () => number, from: number, to: number) => from + Math.floor(next() * (to - from + 1));

/** What was measured over [from, to) of the audio, by category. */
function measure(category: DefectCategory, pcm: Int16Array, from: number, to: number): Finding["evidence"] {
  let peak = 0;
  let squares = 0;
  let atRail = 0;
  for (let i = from; i < to; i++) {
    const x = Math.abs(pcm[i]!) / 32768;
    if (x > peak) peak = x;
    if (x >= 0.99) atRail++;
    squares += x * x;
  }
  if (category === "clipping") return { peak, clippedFraction: atRail / (to - from) };
  if (category === "silence") return { peak };
  return { peak, rms: Math.sqrt(squares / (to - from)) };
}

export function generateLabeledFixture({ seed, sampleRate = 48000, durationSeconds = 8 }: FixtureOptions): LabeledFixture {
  if (!Number.isSafeInteger(seed)) throw new RangeError("seed must be a safe integer");
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000) throw new RangeError("sampleRate must be a whole number of Hz from 8000 to 192000");
  if (!(durationSeconds >= 1 && durationSeconds <= 3600)) throw new RangeError("durationSeconds must be from 1 to 3600");

  const length = Math.round(durationSeconds * sampleRate);
  const totalMs = Math.floor(durationSeconds * 1000);
  const sampleAt = (ms: number) => Math.round((ms * sampleRate) / 1000);
  const layout = random(seed, 1);
  const noise = random(seed, 2);
  const signal = new Float32Array(length);

  // Room tone everywhere, then the words on top of it.
  for (let i = 0; i < length; i++) signal[i] = 0.003 * (2 * noise() - 1);
  const words: Word[] = [];
  let at = between(layout, 100, 200);
  for (;;) {
    const end = at + between(layout, 200, 450);
    if (end > totalMs) break;
    words.push({ text: VOCABULARY[between(layout, 0, VOCABULARY.length - 1)]!, start: at / 1000, end: end / 1000 });
    const pitch = between(layout, 100, 220);
    const first = sampleAt(at);
    const count = sampleAt(end) - first;
    const fade = sampleRate / 100;
    for (let i = 0; i < count; i++) {
      const phase = (2 * Math.PI * pitch * i) / sampleRate;
      const envelope = Math.min(1, i / fade, (count - i) / fade);
      signal[first + i]! += envelope * (0.25 * Math.sin(phase) + 0.1 * Math.sin(2 * phase) + 0.05 * Math.sin(3 * phase));
    }
    at = end + between(layout, 80, 250);
  }

  // The duration is seven equal slots: the even ones are clean, each odd one holds a defect.
  const slot = (k: number) => Math.floor((k * totalMs) / 7);
  const categories: DefectCategory[] = ["clipping", "silence", "noise"];
  for (let i = categories.length - 1; i > 0; i--) {
    const j = between(layout, 0, i);
    [categories[i], categories[j]] = [categories[j]!, categories[i]!];
  }
  const placed = categories.map((category, k) => {
    const from = slot(2 * k + 1) + GUARD_MS;
    const room = slot(2 * k + 2) - GUARD_MS - from;
    const longest = Math.min(room, LONGEST_DEFECT_MS);
    const duration = between(layout, Math.ceil(longest * 0.6), longest);
    const start = from + between(layout, 0, room - duration);
    return { category, startSample: sampleAt(start), endSample: sampleAt(start + duration) };
  });
  for (const { category, startSample, endSample } of placed) {
    const pitch = between(layout, 100, 220);
    for (let i = startSample; i < endSample; i++) {
      // Clipping: a tone driven far past full scale, which toPcm16 flattens against the rail.
      if (category === "clipping") signal[i] = 8 * Math.sin((2 * Math.PI * pitch * (i - startSample)) / sampleRate);
      // A dropout: nothing but a couple of steps of dither.
      else if (category === "silence") signal[i] = (Math.floor(noise() * 5) - 2) / 32768;
      else signal[i]! += 0.25 * (2 * noise() - 1);
    }
  }

  const pcm = toPcm16(signal);
  const wav = new Uint8Array(44 + pcm.byteLength);
  wav.set(new Uint8Array(wavHeader(sampleRate, pcm.byteLength)));
  wav.set(new Uint8Array(pcm.buffer), 44);

  // One deleted word and one added pause, as the transcript editor would save them.
  const deleted = between(layout, 0, words.length - 1);
  const paused = (deleted + between(layout, 1, Math.max(1, words.length - 1))) % words.length;
  const cuts = cutsFromDeleted(words, new Set([deleted]));
  const inserts: Insert[] = [{ at: words[paused]!.start, duration: between(layout, 3, 10) / 10 }];

  const sourceRevision = `fixture-${seed}-${sampleRate}-${length}`;
  const editRevision = editsDigest(cuts, inserts);
  const defects: Finding[] = placed.map(({ category, startSample, endSample }) => ({
    id: `${sourceRevision}-${category}`,
    category,
    severity: SEVERITY[category],
    interval: { startSeconds: startSample / sampleRate, endSeconds: endSample / sampleRate },
    timebase: { sampleRate, startSample, endSample },
    channel: 0,
    evidence: measure(category, pcm, startSample, endSample),
    sourceRevision,
    editRevision,
  }));
  const cleanIntervals = [0, 2, 4, 6].map((k) => ({ startSeconds: slot(k) / 1000, endSeconds: slot(k + 1) / 1000 }));

  return {
    detectorInput: { wav, sampleRate, transcript: { words }, edits: { cuts, inserts } },
    groundTruth: { seed, sampleRate, durationSeconds, defects, cleanIntervals },
  };
}
