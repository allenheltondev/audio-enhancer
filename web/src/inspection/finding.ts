// What audio inspection reports: one problem over one stretch of the source audio. Pure: no React, no
// DOM. Unit tested in finding.test.ts.
//
// Times are in the original (source) audio, as cuts and inserts are, and end exclusive. The interval is
// given in seconds and again in samples; the two must agree to within a sample.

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
  /** Source time, end exclusive. */
  interval: { startSeconds: number; endSeconds: number };
  /** The same interval in samples of the source, end exclusive. */
  timebase: { sampleRate: number; startSample: number; endSample: number };
  /** Zero-based; absent when the finding is not about one channel. */
  channel?: number;
  /** What was measured. */
  evidence: Record<string, number | string | boolean>;
  /** Which version of the source audio and of its edits this was found in. */
  sourceRevision?: string;
  editRevision?: string;
}

export type FindingResult = { ok: true; finding: Finding } | { ok: false; errors: string[] };

/** Slack on the one-sample tolerance for the rounding of seconds times sample rate. */
const EPSILON = 1e-6;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isIndex = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
/** -0 as 0, which is what it reads back as from JSON. */
const unsigned = (value: number) => value + 0;

function check(input: unknown): FindingResult {
  if (!isObject(input)) return { ok: false, errors: ["finding must be an object"] };
  const { id, category, severity, interval, timebase, channel, evidence, sourceRevision, editRevision } = input;
  const errors: string[] = [];

  if (typeof id !== "string" || id === "") errors.push("id must be a non-empty string");
  if (!(FINDING_CATEGORIES as readonly unknown[]).includes(category)) errors.push("category is unknown");
  if (!(SEVERITIES as readonly unknown[]).includes(severity)) errors.push("severity is unknown");

  const { startSeconds, endSeconds } = isObject(interval) ? interval : {};
  const startOk = isFiniteNumber(startSeconds) && startSeconds >= 0;
  if (!startOk) errors.push("interval.startSeconds must be a finite number, 0 or more");
  const endOk = isFiniteNumber(endSeconds) && (!startOk || endSeconds > startSeconds);
  if (!endOk) errors.push("interval.endSeconds must be a finite number after startSeconds");

  const { sampleRate, startSample, endSample } = isObject(timebase) ? timebase : {};
  const rateOk = isFiniteNumber(sampleRate) && sampleRate > 0;
  if (!rateOk) errors.push("timebase.sampleRate must be a positive number");
  const firstOk = isIndex(startSample);
  if (!firstOk) errors.push("timebase.startSample must be an integer, 0 or more");
  const lastOk = isIndex(endSample) && (!firstOk || endSample > startSample);
  if (!lastOk) errors.push("timebase.endSample must be an integer after startSample");

  if (rateOk) {
    const apart = (seconds: number, sample: number) => Math.abs(seconds * sampleRate - sample) > 1 + EPSILON;
    if (startOk && firstOk && apart(startSeconds, startSample)) errors.push("interval.startSeconds and timebase.startSample disagree");
    if (endOk && lastOk && apart(endSeconds, endSample)) errors.push("interval.endSeconds and timebase.endSample disagree");
  }

  if (channel !== undefined && !isIndex(channel)) errors.push("channel must be an integer, 0 or more");

  const measured: [string, number | string | boolean][] = [];
  if (!isObject(evidence)) errors.push("evidence must be an object");
  else {
    for (const [key, value] of Object.entries(evidence)) {
      if (isFiniteNumber(value)) measured.push([key, unsigned(value)]);
      else if (typeof value === "string" || typeof value === "boolean") measured.push([key, value]);
      else errors.push(`evidence.${key} must be a finite number, a string or a boolean`);
    }
  }

  if (sourceRevision !== undefined && typeof sourceRevision !== "string") errors.push("sourceRevision must be a string");
  if (editRevision !== undefined && typeof editRevision !== "string") errors.push("editRevision must be a string");

  if (errors.length) return { ok: false, errors };
  // A copy with the known fields only, so nothing else travels with a finding.
  const finding: Finding = {
    id: id as string,
    category: category as FindingCategory,
    severity: severity as FindingSeverity,
    interval: { startSeconds: unsigned(startSeconds as number), endSeconds: endSeconds as number },
    timebase: { sampleRate: sampleRate as number, startSample: unsigned(startSample as number), endSample: endSample as number },
    evidence: Object.fromEntries(measured),
  };
  if (channel !== undefined) finding.channel = unsigned(channel as number);
  if (sourceRevision !== undefined) finding.sourceRevision = sourceRevision as string;
  if (editRevision !== undefined) finding.editRevision = editRevision as string;
  return { ok: true, finding };
}

/** Checks anything that claims to be a finding. Never throws. */
export function validateFinding(input: unknown): FindingResult {
  try {
    return check(input);
  } catch {
    return { ok: false, errors: ["finding could not be read"] };
  }
}

export function serializeFinding(finding: Finding): string {
  return JSON.stringify(finding);
}

export function parseFinding(text: string): FindingResult {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["finding is not valid JSON"] };
  }
  return validateFinding(input);
}

export function findingDurationSeconds(finding: Finding): number {
  return finding.interval.endSeconds - finding.interval.startSeconds;
}
