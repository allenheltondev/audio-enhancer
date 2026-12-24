// Synthetic recordings with known defects, for testing audio inspection. Pure and deterministic:
// the same options give the same bytes. Unit tested in fixtures.test.ts.
//
// The result has two halves that must stay apart. `detectorInput` is what a detector may see: the
// audio, a transcript and edits. `groundTruth` is what it is scored against. The transcript and the
// edits are made without looking at where the defects are, so neither gives them away.
//
// The clean audio is a tone with a few harmonics for each transcript word, over faint room tone.
// Three defects then go into it, in an order and at places picked by the seed: hard clipping, a
// dropout to digital silence and a burst of loud noise. Everything outside them is a clean control.
// Times are chosen from the seed and the duration alone, so another sample rate gives the same
// recording, to the nearest sample.
import type { Edits, Word } from "../api/types";
import { toPcm16, wavHeader } from "../recorder/wav";
import { cutsFromDeleted, editsDigest } from "../transcript/cuts";
import type { Finding, FindingCategory, FindingSeverity } from "./finding";

export interface FixtureOptions {
  /** Any safe integer. */
  seed: number;
  /** A whole number from 8000 to 384000. */
  sampleRate?: number;
  /** From 1 to 600. */
  durationSeconds?: number;
}

export interface LabeledFixture {
  detectorInput: {
    /** 16-bit mono PCM. */
    wav: Uint8Array;
    sampleRate: number;
    transcript: { words: Word[] };
    edits: Edits;
  };
  groundTruth: {
    seed: number;
    sampleRate: number;
    durationSeconds: number;
    /** In order of start time. */
    defects: Finding[];
    cleanIntervals: { startSeconds: number; endSeconds: number }[];
  };
}

type Defect = Extract<FindingCategory, "clipping" | "silence" | "noise">;
const SEVERITY: Record<Defect, FindingSeverity> = { clipping: "high", silence: "medium", noise: "medium" };

const VOCABULARY = (
  "a quiet morning gives the writer time to read every page before anyone calls while coffee cools beside " +
  "an open window and birds argue over seeds near our old garden wall where light moves slowly across wet stones"
).split(" ");

type Random = () => number;

/** mulberry32: a small seeded generator of numbers in [0, 1). */
function generator(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** A random whole number from `low` to `high`, both included. */
const between = (random: Random, low: number, high: number) => low + Math.floor(random() * (high - low + 1));

function shuffled<T>(random: Random, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = between(random, 0, i);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** At least two words, the last one ending 50 ms before the audio does. */
function makeWords(random: Random, durationSeconds: number): Word[] {
  const last = Math.floor(durationSeconds * 1000) - 50;
  const words: { text: string; start: number; end: number }[] = [];
  let deck: string[] = [];
  let at = between(random, 50, 100);
  for (;;) {
    const end = at + between(random, 150, 350);
    if (end > last) break;
    if (!deck.length) deck = shuffled(random, VOCABULARY);
    words.push({ text: deck.pop()!, start: at, end });
    at = end + between(random, 50, 120);
  }
  words[words.length - 1]!.end = last; // no long stretch without speech at the end
  return words.map(({ text, start, end }) => ({ text, start: start / 1000, end: end / 1000 }));
}

/** One deleted word and one added pause before another. */
function makeEdits(random: Random, words: readonly Word[]): Edits {
  const deleted = between(random, 0, words.length - 2);
  const others = words.map((_, i) => i).filter((i) => i > 0 && i !== deleted);
  const before = others[between(random, 0, others.length - 1)]!;
  return {
    cuts: cutsFromDeleted(words, new Set([deleted])),
    inserts: [{ at: words[before]!.start, duration: between(random, 2, 8) / 10 }],
  };
}

/**
 * Where the defects go. The audio is divided into seven equal slots and each defect fills most of
 * the second, fourth or sixth, so they never touch and there is clean audio around each.
 */
function placeDefects(random: Random, durationSeconds: number, sampleRate: number) {
  const slot = durationSeconds / 7;
  return shuffled<Defect>(random, ["clipping", "silence", "noise"]).map((category, i) => {
    const length = slot * (0.6 + 0.3 * random());
    const start = slot * (2 * i + 1) + (slot - length) * random();
    return { category, startSample: Math.round(start * sampleRate), endSample: Math.round((start + length) * sampleRate) };
  });
}

function addSpeech(samples: Float32Array, random: Random, words: readonly Word[], sampleRate: number): void {
  const fade = 0.01 * sampleRate;
  for (const word of words) {
    const pitch = between(random, 110, 220);
    const from = Math.round(word.start * sampleRate);
    const to = Math.round(word.end * sampleRate);
    for (let i = from; i < to; i++) {
      const phase = (2 * Math.PI * pitch * i) / sampleRate;
      const envelope = Math.min(1, (i - from) / fade, (to - i) / fade); // no clicks at the edges
      samples[i]! += envelope * (0.25 * Math.sin(phase) + 0.1 * Math.sin(2 * phase) + 0.05 * Math.sin(3 * phase));
    }
  }
}

function addDefect(samples: Float32Array, random: Random, category: Defect, from: number, to: number, sampleRate: number): void {
  const pitch = between(random, 110, 220);
  for (let i = from; i < to; i++) {
    if (category === "silence") samples[i] = 0;
    else if (category === "noise") samples[i]! += 0.5 * (random() - 0.5);
    // Driven far past full scale: toPcm16 flattens it against the rails.
    else samples[i] = 8 * Math.sin((2 * Math.PI * pitch * (i - from)) / sampleRate);
  }
}

/** What the stored samples of an interval measure, as fractions of full scale. */
function measure(pcm: Int16Array): { peak: number; rms: number; railRatio: number } {
  let peak = 0;
  let squares = 0;
  let atRail = 0;
  for (const sample of pcm) {
    const x = Math.abs(sample) / 0x8000;
    peak = Math.max(peak, x);
    squares += x * x;
    if (x >= 0.99) atRail++;
  }
  return { peak, rms: Math.sqrt(squares / pcm.length), railRatio: atRail / pcm.length };
}

export function generateLabeledFixture({ seed, sampleRate = 48000, durationSeconds = 8 }: FixtureOptions): LabeledFixture {
  if (!Number.isSafeInteger(seed)) throw new RangeError("seed must be a safe integer");
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 384000) {
    throw new RangeError("sampleRate must be a whole number from 8000 to 384000");
  }
  if (!(durationSeconds >= 1 && durationSeconds <= 600)) throw new RangeError("durationSeconds must be from 1 to 600");

  // Both halves of the seed count, so seeds 2^32 apart differ too.
  const base = (seed >>> 0) ^ Math.imul(Math.floor(seed / 2 ** 32), 0x9e3779b1);
  // A generator each, so that how many numbers one part draws (the noise: one a sample) moves no other.
  const stream = (n: number) => generator(base ^ Math.imul(n, 0x85ebca6b));

  const words = makeWords(stream(1), durationSeconds);
  const edits = makeEdits(stream(2), words);
  const placed = placeDefects(stream(3), durationSeconds, sampleRate);

  const samples = new Float32Array(Math.round(durationSeconds * sampleRate));
  const roomTone = stream(4);
  for (let i = 0; i < samples.length; i++) samples[i] = 0.008 * (roomTone() - 0.5);
  addSpeech(samples, stream(5), words, sampleRate);
  const sound = stream(6);
  for (const { category, startSample, endSample } of placed) {
    addDefect(samples, sound, category, startSample, endSample, sampleRate);
  }

  const pcm = toPcm16(samples);
  const wav = new Uint8Array(44 + pcm.byteLength);
  wav.set(new Uint8Array(wavHeader(sampleRate, pcm.byteLength)));
  wav.set(new Uint8Array(pcm.buffer), 44);

  const sourceRevision = `fixture:${seed}:${sampleRate}:${samples.length}`;
  const editRevision = editsDigest(edits.cuts, edits.inserts);
  const defects = placed.map(({ category, startSample, endSample }): Finding => ({
    id: `fixture-${seed}-${category}`,
    category,
    severity: SEVERITY[category],
    interval: { startSeconds: startSample / sampleRate, endSeconds: endSample / sampleRate },
    timebase: { sampleRate, startSample, endSample },
    channel: 0,
    evidence: measure(pcm.subarray(startSample, endSample)),
    sourceRevision,
    editRevision,
  }));

  const duration = samples.length / sampleRate;
  const cleanIntervals = [0, ...defects.map((d) => d.interval.endSeconds)].map((startSeconds, i) => ({
    startSeconds,
    endSeconds: defects[i]?.interval.startSeconds ?? duration,
  }));

  return {
    detectorInput: { wav, sampleRate, transcript: { words }, edits },
    groundTruth: { seed, sampleRate, durationSeconds: duration, defects, cleanIntervals },
  };
}
