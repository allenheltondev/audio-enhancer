// Synthetic recordings with known defects, to test detectors against. A detector is given only
// `detectorInput`; `groundTruth` says what it should have found. Everything follows from the seed,
// sample rate and duration. Pure: no React, no DOM. Unit tested in fixtures.test.ts.
//
// The "speech" is one tone burst per transcript word over a faint room tone (above digital silence).
// The duration is split into four slots in a seeded order: a clean control, a clipped word, digital
// silence and a noise burst. Where things are placed depends on the seed and duration but not on the
// sample rate, so the same fixture can be compared across rates.
import type { Cut, Insert, Word } from "../api/types";
import { toPcm16, wavHeader } from "../recorder/wav";
import type { Finding, FindingSeverity } from "./finding";

export interface FixtureOptions {
  /** A safe integer. */
  seed: number;
  /** Whole samples per second, 8000 to 192000. */
  sampleRate?: number;
  /** 1 or more. */
  durationSeconds?: number;
}

export interface LabeledFixture {
  detectorInput: {
    /** 16-bit PCM mono WAV. */
    wav: Uint8Array;
    sampleRate: number;
    transcript: { words: Word[] };
    edits: { cuts: Cut[]; inserts: Insert[] };
  };
  groundTruth: {
    seed: number;
    sampleRate: number;
    durationSeconds: number;
    defects: Finding[];
    cleanIntervals: { startSeconds: number; endSeconds: number }[];
  };
}

type Defect = "clipping" | "silence" | "noise";
const SEVERITY: Record<Defect, FindingSeverity> = { clipping: "high", silence: "medium", noise: "medium" };

const VOCABULARY = [
  "amber", "basket", "candle", "dolphin", "engine", "forest", "garden", "harbor", "island", "jacket", "kettle", "lantern",
  "meadow", "needle", "orchard", "pencil", "quartz", "river", "saddle", "timber", "umbrella", "valley", "window", "yellow",
];

const ROOM_TONE = 0.002;
const NOISE = 0.25;
/** Fade at each end of a word, seconds. */
const FADE = 0.01;
const MIN_WORD = 0.1;
/** The longest a defect gets, seconds, however long the fixture is. */
const MAX_DEFECT = 1.5;

/** mulberry32: a small seeded generator of numbers in [0, 1). */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

const between = (random: () => number, low: number, high: number) => low + random() * (high - low);

/** To whole milliseconds, as the API and transcripts keep times. */
const ms = (seconds: number) => Math.round(seconds * 1000) / 1000;

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

interface Span {
  start: number;
  end: number;
}

interface PlacedDefect extends Span {
  category: Defect;
}

/** A word and where the room tone before it begins. */
interface PlacedWord extends Word {
  pauseStart: number;
}

/** One defect in each slot but the clean control's, which is returned as the clean interval. */
function placeSlots(duration: number, random: () => number): { defects: PlacedDefect[]; clean: Span } {
  const order = shuffled(["clean", "clipping", "silence", "noise"] as const, random);
  const slot = duration / order.length;
  const defects: PlacedDefect[] = [];
  let clean: Span = { start: 0, end: 0 };
  order.forEach((category, i) => {
    if (category === "clean") {
      clean = { start: ms((i + 0.05) * slot), end: ms((i + 0.95) * slot) };
      return;
    }
    const length = Math.min(MAX_DEFECT, slot * between(random, 0.5, 0.7));
    const start = i * slot + between(random, 0.1 * slot, 0.9 * slot - length);
    defects.push({ category, start: ms(start), end: ms(start + length) });
  });
  return { defects, clean };
}

/** Words wherever there is no defect, plus one word over each clipped stretch. */
function placeWords(duration: number, defects: readonly PlacedDefect[], random: () => number): PlacedWord[] {
  const maxGap = Math.min(0.15, duration / 40);
  const words: PlacedWord[] = [];
  let bag: string[] = [];
  const nextText = () => {
    if (bag.length === 0) bag = shuffled(VOCABULARY, random);
    return bag.pop()!;
  };

  let from = 0;
  for (const defect of [...defects, undefined]) {
    const until = defect?.start ?? duration;
    let pauseStart = from;
    for (;;) {
      const start = ms(pauseStart + between(random, maxGap * 0.5, maxGap));
      const end = ms(Math.min(start + between(random, 0.18, 0.4), until - maxGap * 0.5));
      if (end - start < MIN_WORD) break;
      words.push({ text: nextText(), start, end, pauseStart });
      pauseStart = end;
    }
    if (!defect) break;
    if (defect.category === "clipping") words.push({ text: nextText(), start: defect.start, end: defect.end, pauseStart });
    from = defect.end;
  }
  return words;
}

/** An unremarkable edit of each kind: a cut inside one pause and an added pause before another word. */
function placeEdits(words: readonly PlacedWord[], random: () => number): { cuts: Cut[]; inserts: Insert[] } {
  // A clipped word starts where the defect does, so it may have no pause before it.
  const [cut, insert] = shuffled(words.filter((w) => w.start - w.pauseStart >= 0.01), random);
  const pause = cut!.start - cut!.pauseStart;
  return {
    cuts: [{ start: ms(cut!.pauseStart + pause / 4), end: ms(cut!.start - pause / 4) }],
    inserts: [{ at: insert!.start, duration: ms(between(random, 0.2, 1)) }],
  };
}

/** The samples a span touches, rounded outward so that any rounding of its times stays inside what was rendered. */
function sampleRange(span: Span, sampleRate: number, length: number): [number, number] {
  return [Math.floor(span.start * sampleRate), Math.min(length, Math.ceil(span.end * sampleRate))];
}

function render(
  length: number, sampleRate: number, words: readonly Word[], defects: readonly PlacedDefect[], random: () => number,
): Float32Array {
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i++) samples[i] = between(random, -ROOM_TONE, ROOM_TONE);

  for (const word of words) {
    const [first, last] = sampleRange(word, sampleRate, length);
    const step = (2 * Math.PI * between(random, 110, 200)) / sampleRate;
    const level = between(random, 0.25, 0.35);
    for (let i = first; i < last; i++) {
      const edge = Math.max(0, Math.min(i - first, last - 1 - i)) / sampleRate;
      const envelope = edge < FADE ? (1 - Math.cos((Math.PI * edge) / FADE)) / 2 : 1;
      const phase = (i - first) * step;
      samples[i] = samples[i]! + (level * envelope * (Math.sin(phase) + Math.sin(2 * phase) / 2 + Math.sin(3 * phase) / 4)) / 1.75;
    }
  }

  for (const defect of defects) {
    const [first, last] = sampleRange(defect, sampleRate, length);
    const step = (2 * Math.PI * between(random, 110, 200)) / sampleRate;
    for (let i = first; i < last; i++) {
      // Clipping: a tone driven to eight times full scale, flat against the rail almost all the time.
      if (defect.category === "clipping") samples[i] = Math.max(-1, Math.min(1, 8 * Math.sin((i - first) * step)));
      else if (defect.category === "silence") samples[i] = 0;
      else samples[i] = between(random, -NOISE, NOISE);
    }
  }
  return samples;
}

function wavBytes(pcm: Int16Array, sampleRate: number): Uint8Array {
  const header = wavHeader(sampleRate, pcm.length * 2);
  const bytes = new Uint8Array(header.byteLength + pcm.length * 2);
  bytes.set(new Uint8Array(header));
  const view = new DataView(bytes.buffer, header.byteLength);
  pcm.forEach((value, i) => view.setInt16(i * 2, value, true));
  return bytes;
}

/** What the written samples of a defect measure. */
function measure(category: Defect, pcm: Int16Array): Finding["evidence"] {
  let peak = 0;
  let squares = 0;
  let railed = 0;
  for (const value of pcm) {
    const x = Math.abs(value) / 0x8000;
    peak = Math.max(peak, x);
    squares += x * x;
    if (x >= 0.99) railed++;
  }
  if (category === "clipping") return { peak, clippedFraction: railed / pcm.length };
  if (category === "silence") return { peak };
  return { peak, rms: Math.sqrt(squares / pcm.length) };
}

export function generateLabeledFixture(options: FixtureOptions): LabeledFixture {
  const { seed, sampleRate = 48000, durationSeconds = 8 } = options;
  if (!Number.isSafeInteger(seed)) throw new RangeError("seed must be a safe integer");
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
    throw new RangeError("sampleRate must be an integer from 8000 to 192000");
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds < 1) throw new RangeError("durationSeconds must be 1 or more");

  // Placement and audio draw from separate streams: the sample rate changes how much the audio draws.
  const mixed = (seed % 0x100000000) ^ Math.imul(Math.floor(seed / 0x100000000), 0x9e3779b9);
  const layout = generator(mixed);
  const { defects, clean } = placeSlots(durationSeconds, layout);
  const words = placeWords(durationSeconds, defects, layout);
  const edits = placeEdits(words, layout);

  const length = Math.round(durationSeconds * sampleRate);
  const pcm = toPcm16(render(length, sampleRate, words, defects, generator(mixed ^ 0x5eed5eed)));

  const id = `fixture-${seed}-${sampleRate}-${durationSeconds}`;
  const findings = defects.map((defect): Finding => {
    const startSample = Math.round(defect.start * sampleRate);
    const endSample = Math.round(defect.end * sampleRate);
    return {
      id: `${id}-${defect.category}`,
      category: defect.category,
      severity: SEVERITY[defect.category],
      interval: { startSeconds: defect.start, endSeconds: defect.end },
      timebase: { sampleRate, startSample, endSample },
      channel: 0,
      evidence: measure(defect.category, pcm.subarray(startSample, endSample)),
      sourceRevision: `${id}-source`,
      editRevision: `${id}-edits`,
    };
  });

  return {
    detectorInput: {
      wav: wavBytes(pcm, sampleRate),
      sampleRate,
      transcript: { words: words.map(({ text, start, end }) => ({ text, start, end })) },
      edits,
    },
    groundTruth: {
      seed,
      sampleRate,
      durationSeconds,
      defects: findings,
      cleanIntervals: [{ startSeconds: clean.start, endSeconds: clean.end }],
    },
  };
}
