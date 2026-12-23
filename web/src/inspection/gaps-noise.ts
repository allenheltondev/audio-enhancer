// Gap and background-noise inspection (#24). Silence duration and changes in the
// non-speech noise floor are measured independently, per channel.
//
// Thresholds (documented here per the issue contract):
// - Analysis frames: 50 ms window, 25 ms hop. Frame level = 20*log10(RMS) in dBFS,
//   floored at -140 dB so digital silence reads as -140 rather than -Infinity.
// - Silence: a frame below -60 dBFS (the ffmpeg silencedetect convention) is silent.
//   Maximal runs of silent frames are merged; a run is reported when its detected
//   duration is >= 2.4 s (the 2.5 s contract bound minus one frame of edge tolerance,
//   since frames straddling non-silent audio are not counted as silent).
//   options.intentionalPauses are subtracted from each run and every uncovered
//   remainder >= 2.4 s is reported for the remainder interval. Pauses affect
//   silence only. A channel that is entirely silent is reported as one silence
//   finding: the -60 dBFS test is absolute and needs no surrounding context.
// - Noise: silent frames are excluded from all floor statistics. The floor track
//   F[f] is the 10th percentile of valid frame levels in a centered +/-0.3 s window
//   (>= 4 valid frames, else undefined); the channel floor CF is the 10th percentile
//   of all defined F (>= 8 defined frames, else no noise judgement is made).
//   Candidate frames have F >= CF + 10 dB; maximal candidate runs >= 1.2 s are
//   confirmed against context: baseline = 10th percentile of valid non-candidate
//   frames within 5 s of the run but outside a 0.4 s guard (>= 8 frames, else the
//   evidence is missing and nothing is reported); region = 10th percentile of valid
//   levels in the run core (run ends trimmed by 0.35 s, >= 4 frames); the finding
//   requires region - baseline >= 12 dB (the ~15 dB contract bound with measurement
//   margin). Speech guards reject cores whose P90-P10 level spread exceeds 12 dB
//   (modulated speech) or whose median zero-crossing rate is below 0.03 (tonal
//   speech; broadband noise sits near 0.5). The reported interval is the run
//   extended while frames stay >= baseline + 8 dB (max 0.5 s each side) and must
//   span >= 1.8 s (the 2 s contract bound minus tolerance).
// - Missing evidence (empty input, too few frames, no surrounding floor or context)
//   reports nothing rather than guessing.
// - Each maximal run yields at most one finding, so overlapping analysis windows
//   never double-count an event; findings are sorted by channel then start time.
// - evidence.noiseFloorDb is the median (silence) or 10th-percentile (noise) frame
//   level inside the reported interval; baselineDb/differenceDb are the surrounding
//   floor and the signed rise over it (noise only).

export interface IntentionalPause {
  start: number;
  end: number;
}

export interface GapNoiseEvidence {
  durationSeconds: number;
  noiseFloorDb?: number;
  baselineDb?: number;
  differenceDb?: number;
}

export interface GapNoiseFinding {
  category: "silence" | "noise";
  channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: GapNoiseEvidence;
}

export interface GapNoiseOptions {
  intentionalPauses?: readonly IntentionalPause[];
}

const FRAME_SECONDS = 0.05;
const HOP_SECONDS = 0.025;
const SILENCE_DB = -60;
const SILENCE_MIN_SECONDS = 2.4;
const FLOOR_HALF_WINDOW_FRAMES = Math.round(0.3 / HOP_SECONDS);
const FLOOR_MIN_FRAMES = 4;
const CHANNEL_FLOOR_MIN_FRAMES = 8;
const CANDIDATE_RISE_DB = 10;
const CANDIDATE_MIN_SECONDS = 1.2;
const CONTEXT_MARGIN_SECONDS = 5;
const CONTEXT_GUARD_SECONDS = 0.4;
const CONTEXT_MIN_FRAMES = 8;
const CORE_TRIM_SECONDS = 0.35;
const CORE_MIN_FRAMES = 4;
const CONFIRM_RISE_DB = 12;
const SPEECH_SPREAD_DB = 12;
const SPEECH_ZCR = 0.03;
const REFINE_RISE_DB = 8;
const REFINE_PAD_FRAMES = Math.ceil(0.5 / HOP_SECONDS);
const NOISE_MIN_SECONDS = 1.8;

const round3 = (x: number) => Math.round(x * 1000) / 1000;
const round4 = (x: number) => Math.round(x * 10000) / 10000;

function percentile(sortedAsc: readonly number[], p: number): number {
  const n = sortedAsc.length;
  if (n === 0) return NaN;
  const pos = (n - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sortedAsc[lo]!;
  if (lo === hi) return a;
  const b = sortedAsc[hi]!;
  return a + (b - a) * (pos - lo);
}

interface AnalysisFrame {
  start: number;
  end: number;
  levelDb: number;
  zcr: number;
}

function analyzeFrames(samples: Float32Array, sampleRate: number): AnalysisFrame[] {
  const frameLen = Math.max(1, Math.round(FRAME_SECONDS * sampleRate));
  const hop = Math.max(1, Math.round(HOP_SECONDS * sampleRate));
  const frames: AnalysisFrame[] = [];
  for (let start = 0; start + frameLen <= samples.length; start += hop) {
    let sumSq = 0;
    let crossings = 0;
    let prev = samples[start]!;
    sumSq += prev * prev;
    for (let i = start + 1; i < start + frameLen; i++) {
      const v = samples[i]!;
      sumSq += v * v;
      if ((v >= 0) !== (prev >= 0)) crossings++;
      prev = v;
    }
    const rms = Math.sqrt(sumSq / frameLen);
    // 1e-7 floors the level at -140 dBFS for digital silence.
    const levelDb = 20 * Math.log10(Math.max(rms, 1e-7));
    frames.push({
      start: start / sampleRate,
      end: (start + frameLen) / sampleRate,
      levelDb,
      zcr: crossings / frameLen,
    });
  }
  return frames;
}

function normalizePauses(
  pauses: readonly IntentionalPause[] | undefined,
  duration: number,
): { start: number; end: number }[] {
  if (!pauses || pauses.length === 0) return [];
  const cleaned = pauses
    .filter((p) => Number.isFinite(p.start) && Number.isFinite(p.end) && p.end > p.start)
    .map((p) => ({ start: Math.max(0, p.start), end: Math.min(duration, p.end) }))
    .filter((p) => p.end > p.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const p of cleaned) {
    const last = merged[merged.length - 1];
    if (last && p.start <= last.end) last.end = Math.max(last.end, p.end);
    else merged.push({ start: p.start, end: p.end });
  }
  return merged;
}

function subtractPauses(
  start: number,
  end: number,
  pauses: readonly { start: number; end: number }[],
): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let cursor = start;
  for (const p of pauses) {
    if (p.end <= cursor) continue;
    if (p.start >= end) break;
    if (p.start > cursor) out.push({ start: cursor, end: Math.min(p.start, end) });
    cursor = Math.max(cursor, p.end);
    if (cursor >= end) break;
  }
  if (cursor < end) out.push({ start: cursor, end });
  return out;
}

function detectSilence(
  frames: readonly AnalysisFrame[],
  channel: number,
  pauses: readonly { start: number; end: number }[],
): GapNoiseFinding[] {
  const findings: GapNoiseFinding[] = [];
  const n = frames.length;
  let i = 0;
  while (i < n) {
    if (frames[i]!.levelDb >= SILENCE_DB) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && frames[j + 1]!.levelDb < SILENCE_DB) j++;
    const runStart = frames[i]!.start;
    const runEnd = frames[j]!.end;
    if (runEnd - runStart >= SILENCE_MIN_SECONDS) {
      for (const rem of subtractPauses(runStart, runEnd, pauses)) {
        if (rem.end - rem.start < SILENCE_MIN_SECONDS) continue;
        const levels: number[] = [];
        for (let k = i; k <= j; k++) {
          const f = frames[k]!;
          if (f.end <= rem.start || f.start >= rem.end) continue;
          levels.push(f.levelDb);
        }
        levels.sort((a, b) => a - b);
        const evidence: GapNoiseEvidence = { durationSeconds: round3(rem.end - rem.start) };
        if (levels.length > 0) evidence.noiseFloorDb = round3(percentile(levels, 0.5));
        findings.push({
          category: "silence",
          channel,
          interval: { startSeconds: round4(rem.start), endSeconds: round4(rem.end) },
          evidence,
        });
      }
    }
    i = j + 1;
  }
  return findings;
}

function confirmNoiseRun(
  frames: readonly AnalysisFrame[],
  valid: readonly boolean[],
  candidate: readonly boolean[],
  a: number,
  b: number,
  channel: number,
): GapNoiseFinding | null {
  const n = frames.length;
  const runStart = frames[a]!.start;
  const runEnd = frames[b]!.end;
  // Surrounding context: valid non-candidate frames within 5 s, outside a 0.4 s guard.
  const contextLevels: number[] = [];
  for (let k = 0; k < n; k++) {
    if (!valid[k] || candidate[k]) continue;
    const f = frames[k]!;
    if (f.end < runStart - CONTEXT_MARGIN_SECONDS || f.start > runEnd + CONTEXT_MARGIN_SECONDS) continue;
    if (f.end > runStart - CONTEXT_GUARD_SECONDS && f.start < runEnd + CONTEXT_GUARD_SECONDS) continue;
    contextLevels.push(f.levelDb);
  }
  if (contextLevels.length < CONTEXT_MIN_FRAMES) return null; // missing evidence
  contextLevels.sort((x, y) => x - y);
  const baselineDb = percentile(contextLevels, 0.1);
  // Run core: ends trimmed so edge frames cannot dilute the region level.
  const coreLevels: number[] = [];
  const coreZcr: number[] = [];
  for (let k = a; k <= b; k++) {
    const f = frames[k]!;
    if (f.start < runStart + CORE_TRIM_SECONDS || f.end > runEnd - CORE_TRIM_SECONDS) continue;
    if (!valid[k]) continue;
    coreLevels.push(f.levelDb);
    coreZcr.push(f.zcr);
  }
  if (coreLevels.length < CORE_MIN_FRAMES) return null;
  const sortedCore = [...coreLevels].sort((x, y) => x - y);
  const regionDb = percentile(sortedCore, 0.1);
  const differenceDb = regionDb - baselineDb;
  if (differenceDb < CONFIRM_RISE_DB) return null;
  // Speech guards: modulated level spread or tonal zero-crossing rate means speech.
  if (percentile(sortedCore, 0.9) - percentile(sortedCore, 0.1) > SPEECH_SPREAD_DB) return null;
  const sortedZcr = [...coreZcr].sort((x, y) => x - y);
  if (percentile(sortedZcr, 0.5) < SPEECH_ZCR) return null;
  // Refine the interval: extend the run while frames stay above baseline + 8 dB.
  const threshold = baselineDb + REFINE_RISE_DB;
  let lo = a;
  let hi = b;
  while (lo > 0 && lo - 1 >= a - REFINE_PAD_FRAMES && frames[lo - 1]!.levelDb >= threshold) lo--;
  while (hi < n - 1 && hi + 1 <= b + REFINE_PAD_FRAMES && frames[hi + 1]!.levelDb >= threshold) hi++;
  const start = frames[lo]!.start;
  const end = frames[hi]!.end;
  if (end - start < NOISE_MIN_SECONDS) return null;
  return {
    category: "noise",
    channel,
    interval: { startSeconds: round4(start), endSeconds: round4(end) },
    evidence: {
      durationSeconds: round3(end - start),
      noiseFloorDb: round3(regionDb),
      baselineDb: round3(baselineDb),
      differenceDb: round3(differenceDb),
    },
  };
}

function detectNoise(frames: readonly AnalysisFrame[], channel: number): GapNoiseFinding[] {
  const findings: GapNoiseFinding[] = [];
  const n = frames.length;
  if (n === 0) return findings;
  const valid = frames.map((f) => f.levelDb >= SILENCE_DB);
  // Floor track: 10th percentile of valid levels in a centered +/-0.3 s window.
  const floorTrack: number[] = new Array<number>(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - FLOOR_HALF_WINDOW_FRAMES);
    const hi = Math.min(n - 1, i + FLOOR_HALF_WINDOW_FRAMES);
    const levels: number[] = [];
    for (let j = lo; j <= hi; j++) if (valid[j]) levels.push(frames[j]!.levelDb);
    if (levels.length >= FLOOR_MIN_FRAMES) {
      levels.sort((a, b) => a - b);
      floorTrack[i] = percentile(levels, 0.1);
    }
  }
  const defined = floorTrack.filter((v) => !Number.isNaN(v)).sort((a, b) => a - b);
  if (defined.length < CHANNEL_FLOOR_MIN_FRAMES) return findings; // no floor context
  const channelFloor = percentile(defined, 0.1);
  const candidate = floorTrack.map((v) => !Number.isNaN(v) && v >= channelFloor + CANDIDATE_RISE_DB);
  let i = 0;
  while (i < n) {
    if (!candidate[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && candidate[j + 1]) j++;
    const runStart = frames[i]!.start;
    const runEnd = frames[j]!.end;
    if (runEnd - runStart >= CANDIDATE_MIN_SECONDS) {
      const finding = confirmNoiseRun(frames, valid, candidate, i, j, channel);
      if (finding) findings.push(finding);
    }
    i = j + 1;
  }
  return findings;
}

export function detectGapsAndNoise(
  channels: readonly Float32Array[],
  sampleRate: number,
  options?: GapNoiseOptions,
): GapNoiseFinding[] {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return [];
  if (!Array.isArray(channels) || channels.length === 0) return [];
  const findings: GapNoiseFinding[] = [];
  for (let c = 0; c < channels.length; c++) {
    const samples = channels[c];
    if (!samples || samples.length === 0) continue;
    const frames = analyzeFrames(samples, sampleRate);
    if (frames.length === 0) continue;
    const duration = frames[frames.length - 1]!.end;
    const pauses = normalizePauses(options?.intentionalPauses, duration);
    findings.push(...detectSilence(frames, c, pauses));
    findings.push(...detectNoise(frames, c));
  }
  findings.sort(
    (x, y) =>
      x.channel - y.channel ||
      x.interval.startSeconds - y.interval.startSeconds ||
      x.interval.endSeconds - y.interval.endSeconds,
  );
  return findings;
}
