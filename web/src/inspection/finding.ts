// One result of audio inspection: what was found, where in the source audio and on what evidence.
// Pure: no React, no DOM. Unit tested in finding.test.ts.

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
  /** Seconds of the source audio; the end is exclusive. */
  interval: { startSeconds: number; endSeconds: number };
  /** The same interval in samples of the source audio; the end is exclusive. */
  timebase: { sampleRate: number; startSample: number; endSample: number };
  /** Zero-based. */
  channel?: number;
  /** What was measured. */
  evidence: Record<string, number | string | boolean>;
  /** Which source audio and which edits the finding was made on. */
  sourceRevision?: string;
  editRevision?: string;
}

export type FindingResult = { ok: true; finding: Finding } | { ok: false; errors: string[] };

/** Slack on the one sample that seconds and samples may disagree by, for times that are not exact in binary. */
const EPSILON = 1e-6;

const isObject = (value: unknown): value is Record<string, unknown> =>
  Object.prototype.toString.call(value) === "[object Object]";

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

const isIndex = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Checks anything against Finding. An accepted finding is a copy holding only Finding's fields. */
export function validateFinding(input: unknown): FindingResult {
  if (!isObject(input)) return { ok: false, errors: ["finding must be an object"] };
  const errors: string[] = [];
  const { id, category, severity, interval, timebase, channel, evidence, sourceRevision, editRevision } = input;

  if (typeof id !== "string" || id === "") errors.push("id must be a non-empty string");
  if (!FINDING_CATEGORIES.includes(category as FindingCategory)) {
    errors.push(`category must be one of ${FINDING_CATEGORIES.join(", ")}`);
  }
  if (!SEVERITIES.includes(severity as FindingSeverity)) errors.push(`severity must be one of ${SEVERITIES.join(", ")}`);

  const { startSeconds, endSeconds } = isObject(interval) ? interval : {};
  if (!isFiniteNumber(startSeconds) || startSeconds < 0) errors.push("interval.startSeconds must be a finite number, 0 or more");
  if (!isFiniteNumber(endSeconds) || !(endSeconds > (startSeconds as number))) {
    errors.push("interval.endSeconds must be a finite number after startSeconds");
  }

  const { sampleRate, startSample, endSample } = isObject(timebase) ? timebase : {};
  if (!isFiniteNumber(sampleRate) || sampleRate <= 0) errors.push("timebase.sampleRate must be a positive number");
  if (!isIndex(startSample)) errors.push("timebase.startSample must be an integer, 0 or more");
  if (!isIndex(endSample) || !(endSample > (startSample as number))) {
    errors.push("timebase.endSample must be an integer after startSample");
  }

  // Only meaningful once both are well formed.
  if (errors.length === 0) {
    const rate = sampleRate as number;
    if (Math.abs((startSeconds as number) * rate - (startSample as number)) > 1 + EPSILON) {
      errors.push("interval.startSeconds and timebase.startSample disagree by more than one sample");
    }
    if (Math.abs((endSeconds as number) * rate - (endSample as number)) > 1 + EPSILON) {
      errors.push("interval.endSeconds and timebase.endSample disagree by more than one sample");
    }
  }

  if (channel !== undefined && !isIndex(channel)) errors.push("channel must be an integer, 0 or more");
  if (!isObject(evidence)) {
    errors.push("evidence must be an object");
  } else if (!Object.values(evidence).every((v) => typeof v === "string" || typeof v === "boolean" || isFiniteNumber(v))) {
    errors.push("evidence values must be finite numbers, strings or booleans");
  }
  if (sourceRevision !== undefined && typeof sourceRevision !== "string") errors.push("sourceRevision must be a string");
  if (editRevision !== undefined && typeof editRevision !== "string") errors.push("editRevision must be a string");

  if (errors.length > 0) return { ok: false, errors };
  const finding: Finding = {
    id: id as string,
    category: category as FindingCategory,
    severity: severity as FindingSeverity,
    interval: { startSeconds: startSeconds as number, endSeconds: endSeconds as number },
    timebase: { sampleRate: sampleRate as number, startSample: startSample as number, endSample: endSample as number },
    evidence: { ...(evidence as Finding["evidence"]) },
  };
  if (channel !== undefined) finding.channel = channel as number;
  if (sourceRevision !== undefined) finding.sourceRevision = sourceRevision as string;
  if (editRevision !== undefined) finding.editRevision = editRevision as string;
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
