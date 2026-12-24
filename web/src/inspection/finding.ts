// What audio inspection reports: one problem (category and severity) over an interval of one
// recording, with the measurements that show it. Pure, no React, no DOM. Unit tested in
// finding.test.ts.
//
// Times are on the source timeline (the original audio, before cuts and added pauses), the one cuts
// use. The interval is given twice, in seconds and in samples of `timebase.sampleRate`; both are end
// exclusive and must agree to within one sample. The revisions say which audio and which edits a
// finding was made from, so a stale one can be recognized.

export const FINDING_CATEGORIES = [
  "clipping", "level-change", "silence", "noise", "abrupt-edit", "pace", "repeated-phrase",
] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];

const SEVERITIES = ["low", "medium", "high"] as const;
export type FindingSeverity = (typeof SEVERITIES)[number];

export interface Finding {
  id: string;
  category: FindingCategory;
  severity: FindingSeverity;
  /** Seconds of source time, end exclusive. */
  interval: { startSeconds: number; endSeconds: number };
  /** The same interval in samples, end exclusive. */
  timebase: { sampleRate: number; startSample: number; endSample: number };
  /** Zero-based; absent when the finding is not about one channel. */
  channel?: number;
  /** What was measured, by name. */
  evidence: Record<string, number | string | boolean>;
  sourceRevision?: string;
  editRevision?: string;
}

export type FindingResult = { ok: true; finding: Finding } | { ok: false; errors: string[] };

/** Slack, in samples, for the floating point error of seconds times the sample rate. */
const ROUNDING = 1e-6;

const isObject = (x: unknown): x is Record<string, unknown> => Object.prototype.toString.call(x) === "[object Object]";
const isFiniteNumber = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isIndex = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

/** Checks a finding from anywhere. The finding returned is a copy with only the fields above. */
export function validateFinding(input: unknown): FindingResult {
  if (!isObject(input)) return { ok: false, errors: ["finding must be an object"] };
  const errors: string[] = [];
  const { id, category, severity, interval, timebase, channel, evidence, sourceRevision, editRevision } = input;

  if (typeof id !== "string" || id === "") errors.push("id must be a non-empty string");
  if (!(FINDING_CATEGORIES as readonly unknown[]).includes(category)) errors.push("category is not a known category");
  if (!(SEVERITIES as readonly unknown[]).includes(severity)) errors.push("severity must be low, medium or high");

  const { startSeconds, endSeconds } = isObject(interval) ? interval : {};
  if (!isFiniteNumber(startSeconds) || startSeconds < 0) errors.push("interval.startSeconds must be a number of 0 or more");
  if (!isFiniteNumber(endSeconds) || (isFiniteNumber(startSeconds) && endSeconds <= startSeconds)) {
    errors.push("interval.endSeconds must be a number after startSeconds");
  }

  const { sampleRate, startSample, endSample } = isObject(timebase) ? timebase : {};
  if (!isFiniteNumber(sampleRate) || sampleRate <= 0) errors.push("timebase.sampleRate must be a positive number");
  if (!isIndex(startSample)) errors.push("timebase.startSample must be an integer of 0 or more");
  if (!isIndex(endSample) || (isIndex(startSample) && endSample <= startSample)) {
    errors.push("timebase.endSample must be an integer after startSample");
  }

  // Only meaningful once both forms of the interval are sound.
  if (!errors.some((e) => e.startsWith("interval.") || e.startsWith("timebase."))) {
    const differs = (seconds: unknown, sample: unknown) =>
      !(Math.abs((seconds as number) * (sampleRate as number) - (sample as number)) <= 1 + ROUNDING);
    if (differs(startSeconds, startSample)) errors.push("interval.startSeconds and timebase.startSample disagree");
    if (differs(endSeconds, endSample)) errors.push("interval.endSeconds and timebase.endSample disagree");
  }

  if (channel !== undefined && !isIndex(channel)) errors.push("channel must be an integer of 0 or more");

  if (!isObject(evidence)) errors.push("evidence must be an object");
  else {
    for (const [name, value] of Object.entries(evidence)) {
      if (!(isFiniteNumber(value) || typeof value === "string" || typeof value === "boolean")) {
        errors.push(`evidence.${name} must be a finite number, a string or a boolean`);
      }
    }
  }

  if (sourceRevision !== undefined && typeof sourceRevision !== "string") errors.push("sourceRevision must be a string");
  if (editRevision !== undefined && typeof editRevision !== "string") errors.push("editRevision must be a string");

  if (errors.length) return { ok: false, errors };
  const finding = {
    id, category, severity,
    interval: { startSeconds, endSeconds },
    timebase: { sampleRate, startSample, endSample },
    ...(channel !== undefined && { channel }),
    evidence: Object.fromEntries(Object.entries(evidence as Record<string, unknown>)),
    ...(sourceRevision !== undefined && { sourceRevision }),
    ...(editRevision !== undefined && { editRevision }),
  } as Finding;
  return { ok: true, finding };
}

export function serializeFinding(finding: Finding): string {
  return JSON.stringify(finding);
}

export function parseFinding(text: string): FindingResult {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["not valid JSON"] };
  }
  return validateFinding(input);
}

export function findingDurationSeconds(finding: Finding): number {
  return finding.interval.endSeconds - finding.interval.startSeconds;
}
