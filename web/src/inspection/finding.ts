// A finding from inspecting audio: what was found, where, and the evidence for it.
// Pure logic: no React, no DOM. Unit tested in finding.test.ts.
//
// A finding ties a category and severity to an interval of the source audio, in both seconds and
// samples, with the measured evidence that produced it and the revisions of the source and edits
// it was computed from. Validation never throws; it collects every problem it finds.

/** The kinds of defect an inspection can report. */
export const FINDING_CATEGORIES = [
  "clipping",
  "level-change",
  "silence",
  "noise",
  "abrupt-edit",
  "pace",
  "repeated-phrase",
] as const;

export type FindingCategory = (typeof FINDING_CATEGORIES)[number];

export type FindingSeverity = "low" | "medium" | "high";

const FINDING_SEVERITIES: readonly FindingSeverity[] = ["low", "medium", "high"];

/** One defect found in the audio, with the evidence that produced it. */
export interface Finding {
  id: string;
  category: FindingCategory;
  severity: FindingSeverity;
  /** Source time in seconds, end exclusive. */
  interval: { startSeconds: number; endSeconds: number };
  /** The same interval in samples at the source's sample rate, end exclusive. */
  timebase: { sampleRate: number; startSample: number; endSample: number };
  /** Zero-based channel, when the finding is on one channel of a multi-channel source. */
  channel?: number;
  /** The measured values behind the finding (peak, RMS, counts, ...). */
  evidence: Record<string, number | string | boolean>;
  /** Revision of the source audio the finding was computed from. */
  sourceRevision?: string;
  /** Revision of the edits the finding was computed against. */
  editRevision?: string;
}

export type FindingValidation = { ok: true; finding: Finding } | { ok: false; errors: string[] };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Checks an unknown value as a Finding, collecting every problem rather than throwing.
 * The interval and the timebase must agree to within one sample.
 */
export function validateFinding(input: unknown): FindingValidation {
  const errors: string[] = [];
  if (!isObject(input)) return { ok: false, errors: ["finding must be an object"] };

  const id = input.id;
  if (typeof id !== "string" || id.length === 0) errors.push("id must be a non-empty string");

  const category = input.category;
  if (typeof category !== "string" || !(FINDING_CATEGORIES as readonly string[]).includes(category)) {
    errors.push(`category must be one of: ${FINDING_CATEGORIES.join(", ")}`);
  }

  const severity = input.severity;
  if (typeof severity !== "string" || !FINDING_SEVERITIES.includes(severity as FindingSeverity)) {
    errors.push(`severity must be one of: ${FINDING_SEVERITIES.join(", ")}`);
  }

  const interval = input.interval;
  let startSeconds = 0;
  let endSeconds = 0;
  if (!isObject(interval)) {
    errors.push("interval must be an object with startSeconds and endSeconds");
  } else {
    startSeconds = interval.startSeconds as number;
    endSeconds = interval.endSeconds as number;
    if (!isFiniteNumber(startSeconds)) errors.push("interval.startSeconds must be a finite number");
    else if (startSeconds < 0) errors.push("interval.startSeconds must not be negative");
    if (!isFiniteNumber(endSeconds)) errors.push("interval.endSeconds must be a finite number");
    if (isFiniteNumber(startSeconds) && isFiniteNumber(endSeconds) && endSeconds <= startSeconds) {
      errors.push("interval.endSeconds must be greater than interval.startSeconds");
    }
  }

  const timebase = input.timebase;
  let sampleRate = 0;
  let startSample = 0;
  let endSample = 0;
  if (!isObject(timebase)) {
    errors.push("timebase must be an object with sampleRate, startSample and endSample");
  } else {
    sampleRate = timebase.sampleRate as number;
    startSample = timebase.startSample as number;
    endSample = timebase.endSample as number;
    if (!isFiniteNumber(sampleRate) || sampleRate <= 0) errors.push("timebase.sampleRate must be a positive finite number");
    if (!Number.isInteger(startSample) || startSample < 0) errors.push("timebase.startSample must be a non-negative integer");
    if (!Number.isInteger(endSample)) errors.push("timebase.endSample must be an integer");
    if (Number.isInteger(startSample) && Number.isInteger(endSample) && endSample <= startSample) {
      errors.push("timebase.endSample must be greater than timebase.startSample");
    }
  }

  // The interval and the timebase describe the same span; they may disagree by at most one sample.
  if (isFiniteNumber(startSeconds) && isFiniteNumber(endSeconds) && startSeconds >= 0 && endSeconds > startSeconds
    && isFiniteNumber(sampleRate) && sampleRate > 0
    && Number.isInteger(startSample) && startSample >= 0 && Number.isInteger(endSample) && endSample > startSample) {
    if (Math.abs(startSeconds * sampleRate - startSample) > 1) {
      errors.push("interval.startSeconds and timebase.startSample disagree by more than one sample");
    }
    if (Math.abs(endSeconds * sampleRate - endSample) > 1) {
      errors.push("interval.endSeconds and timebase.endSample disagree by more than one sample");
    }
  }

  const channel = input.channel;
  if (channel !== undefined && (!Number.isInteger(channel) || (channel as number) < 0)) {
    errors.push("channel must be a non-negative integer");
  }

  const evidence = input.evidence;
  if (!isObject(evidence)) {
    errors.push("evidence must be an object");
  } else {
    for (const [key, value] of Object.entries(evidence)) {
      if (typeof value === "number" && !Number.isFinite(value)) {
        errors.push(`evidence.${key} must be a finite number`);
      } else if (typeof value !== "number" && typeof value !== "string" && typeof value !== "boolean") {
        errors.push(`evidence.${key} must be a number, string or boolean`);
      }
    }
  }

  for (const key of ["sourceRevision", "editRevision"] as const) {
    const revision = input[key];
    if (revision !== undefined && typeof revision !== "string") {
      errors.push(`${key} must be a string`);
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  const finding: Finding = {
    id: id as string,
    category: category as FindingCategory,
    severity: severity as FindingSeverity,
    interval: { startSeconds, endSeconds },
    timebase: { sampleRate, startSample, endSample },
    evidence: evidence as Finding["evidence"],
  };
  if (channel !== undefined) finding.channel = channel as number;
  if (typeof input.sourceRevision === "string") finding.sourceRevision = input.sourceRevision;
  if (typeof input.editRevision === "string") finding.editRevision = input.editRevision;
  return { ok: true, finding };
}

/** The finding as JSON text. */
export function serializeFinding(finding: Finding): string {
  return JSON.stringify(finding);
}

/** Parses JSON text back into a Finding, validating it. Malformed JSON is not an exception. */
export function parseFinding(text: string): FindingValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["not valid JSON"] };
  }
  return validateFinding(parsed);
}

/** The finding's length in seconds. */
export function findingDurationSeconds(finding: Finding): number {
  return finding.interval.endSeconds - finding.interval.startSeconds;
}
