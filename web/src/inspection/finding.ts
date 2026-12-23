// A finding is one defect the inspection found in a recording: what kind, how bad, where in the
// source audio, and the measured evidence behind it. Findings are pure data: validated on the way
// in, serialized as JSON for storage and transport, and unit tested in finding.test.ts.
//
// Times are kept in two bases that must agree. `interval` is in seconds of source time (end
// exclusive), which is what the transcript, the timeline and the player use. `timebase` pins the
// same span to exact sample indices at a known sample rate (end exclusive), so a detector can
// point at samples without rounding drift. Validation rejects a finding whose two bases disagree
// by more than one sample.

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

export interface Finding {
  id: string;
  category: FindingCategory;
  severity: FindingSeverity;
  /** Source time in seconds, end exclusive. */
  interval: { startSeconds: number; endSeconds: number };
  /** The same span as sample indices at `sampleRate`, end exclusive. */
  timebase: { sampleRate: number; startSample: number; endSample: number };
  /** Zero-based channel index; omitted when the finding is not tied to one channel. */
  channel?: number;
  /** Measured values behind the finding (peak level, noise floor, ...). */
  evidence: Record<string, number | string | boolean>;
  /** Identifies the source the finding was measured on. */
  sourceRevision?: string;
  /** Identifies the edit state the finding refers to. */
  editRevision?: string;
}

export type FindingValidation = { ok: true; finding: Finding } | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate an unknown value as a Finding. Never throws: every problem is collected into the
 * returned errors, so a caller can report all of them at once.
 */
export function validateFinding(input: unknown): FindingValidation {
  const errors: string[] = [];
  if (!isRecord(input)) return { ok: false, errors: ["finding must be an object"] };

  const id = input.id;
  if (typeof id !== "string" || id.length === 0) errors.push("id must be a non-empty string");

  const category = input.category;
  if (typeof category !== "string" || !(FINDING_CATEGORIES as readonly string[]).includes(category)) {
    errors.push(`category must be one of ${FINDING_CATEGORIES.join(", ")}`);
  }

  const severity = input.severity;
  if (typeof severity !== "string" || !FINDING_SEVERITIES.includes(severity as FindingSeverity)) {
    errors.push(`severity must be one of ${FINDING_SEVERITIES.join(", ")}`);
  }

  // Interval: seconds of source time.
  let startSeconds = NaN;
  let endSeconds = NaN;
  const interval = input.interval;
  if (!isRecord(interval)) {
    errors.push("interval must be an object");
  } else {
    startSeconds = interval.startSeconds as number;
    endSeconds = interval.endSeconds as number;
    if (typeof startSeconds !== "number" || !Number.isFinite(startSeconds) || startSeconds < 0) {
      errors.push("interval.startSeconds must be a finite number >= 0");
    }
    if (typeof endSeconds !== "number" || !Number.isFinite(endSeconds)) {
      errors.push("interval.endSeconds must be a finite number");
    } else if (typeof startSeconds === "number" && Number.isFinite(startSeconds) && endSeconds <= startSeconds) {
      errors.push("interval.endSeconds must be greater than interval.startSeconds");
    }
  }

  // Timebase: the same span in samples.
  let sampleRate = NaN;
  let startSample = NaN;
  let endSample = NaN;
  const timebase = input.timebase;
  if (!isRecord(timebase)) {
    errors.push("timebase must be an object");
  } else {
    sampleRate = timebase.sampleRate as number;
    startSample = timebase.startSample as number;
    endSample = timebase.endSample as number;
    if (typeof sampleRate !== "number" || !Number.isFinite(sampleRate) || sampleRate <= 0) {
      errors.push("timebase.sampleRate must be a finite number > 0");
    }
    if (typeof startSample !== "number" || !Number.isInteger(startSample) || startSample < 0) {
      errors.push("timebase.startSample must be a non-negative integer");
    }
    if (typeof endSample !== "number" || !Number.isInteger(endSample)) {
      errors.push("timebase.endSample must be an integer");
    } else if (typeof startSample === "number" && Number.isInteger(startSample) && endSample <= startSample) {
      errors.push("timebase.endSample must be greater than timebase.startSample");
    }
  }

  // The two bases must describe the same span, within one sample of slack for rounding.
  if (
    Number.isFinite(startSeconds) && Number.isFinite(endSeconds) && startSeconds >= 0 && endSeconds > startSeconds &&
    Number.isFinite(sampleRate) && sampleRate > 0 &&
    Number.isInteger(startSample) && startSample >= 0 && Number.isInteger(endSample) && endSample > startSample
  ) {
    const expectedStart = startSeconds * sampleRate;
    const expectedEnd = endSeconds * sampleRate;
    if (Math.abs(startSample - expectedStart) > 1 || Math.abs(endSample - expectedEnd) > 1) {
      errors.push("interval and timebase disagree by more than one sample");
    }
  }

  const channel = input.channel;
  if (channel !== undefined && (typeof channel !== "number" || !Number.isInteger(channel) || channel < 0)) {
    errors.push("channel must be a non-negative integer");
  }

  const evidence = input.evidence;
  if (!isRecord(evidence)) {
    errors.push("evidence must be an object");
  } else {
    for (const [key, value] of Object.entries(evidence)) {
      if (typeof value === "number" && !Number.isFinite(value)) {
        errors.push(`evidence.${key} must be finite`);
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

/** A finding as JSON text, for storage and transport. */
export function serializeFinding(finding: Finding): string {
  return JSON.stringify(finding);
}

/** Read a finding back from JSON text. Malformed JSON or an invalid finding returns `{ok: false}`. */
export function parseFinding(text: string): FindingValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["not valid JSON"] };
  }
  return validateFinding(parsed);
}

/** How long the finding's interval lasts, in seconds. */
export function findingDurationSeconds(finding: Finding): number {
  return finding.interval.endSeconds - finding.interval.startSeconds;
}
