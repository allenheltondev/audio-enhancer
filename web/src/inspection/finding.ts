// What an audio inspection reports: a finding with a category, a severity, where it is
// (both in seconds and in samples, so detectors and renderers can disagree by at most one
// sample), the measured evidence behind it, and the source/edit revisions it was made
// against. Pure apart from JSON: no React, no DOM. Unit tested in finding.test.ts;
// fixtures that produce known findings live in fixtures.ts.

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

/** One defect an inspection found in a recording. */
export interface Finding {
  id: string;
  category: FindingCategory;
  severity: FindingSeverity;
  /** Where the finding lies, in seconds of the source audio; end exclusive. */
  interval: { startSeconds: number; endSeconds: number };
  /** The same stretch in samples at `sampleRate`; end exclusive. */
  timebase: { sampleRate: number; startSample: number; endSample: number };
  /** Zero-based channel the finding was measured on, when it is not the mix. */
  channel?: number;
  /** The measurements that back the finding (peak, RMS, durations, counts...). */
  evidence: Record<string, number | string | boolean>;
  /** Revision of the source audio the finding was made against, if tracked. */
  sourceRevision?: string;
  /** Revision of the edit list the finding was made against, if tracked. */
  editRevision?: string;
}

export type FindingValidation = { ok: true; finding: Finding } | { ok: false; errors: string[] };

/** Slack for float noise when comparing seconds against samples; disagreement beyond one whole sample is an error. */
const SAMPLE_SLACK = 1 + 1e-6;

/** All the ways `input` is not a valid finding; never throws. */
export function validateFinding(input: unknown): FindingValidation {
  const errors: string[] = [];
  try {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return { ok: false, errors: ["finding must be an object"] };
    }
    const f = input as Record<string, unknown>;

    if (typeof f.id !== "string" || f.id.length === 0) errors.push("id must be a non-empty string");

    if (typeof f.category !== "string" || !(FINDING_CATEGORIES as readonly string[]).includes(f.category)) {
      errors.push(`category must be one of ${FINDING_CATEGORIES.join(", ")}`);
    }
    if (typeof f.severity !== "string" || !FINDING_SEVERITIES.includes(f.severity as FindingSeverity)) {
      errors.push(`severity must be one of ${FINDING_SEVERITIES.join(", ")}`);
    }

    const interval = f.interval;
    let startSeconds = NaN;
    let endSeconds = NaN;
    if (typeof interval !== "object" || interval === null || Array.isArray(interval)) {
      errors.push("interval must be an object with startSeconds and endSeconds");
    } else {
      startSeconds = (interval as Record<string, unknown>).startSeconds as number;
      endSeconds = (interval as Record<string, unknown>).endSeconds as number;
      if (typeof startSeconds !== "number" || !Number.isFinite(startSeconds) || startSeconds < 0) {
        errors.push("interval.startSeconds must be a finite number >= 0");
      }
      if (typeof endSeconds !== "number" || !Number.isFinite(endSeconds)) {
        errors.push("interval.endSeconds must be a finite number");
      } else if (Number.isFinite(startSeconds) && endSeconds <= startSeconds) {
        errors.push("interval.endSeconds must be greater than interval.startSeconds");
      }
    }

    const timebase = f.timebase;
    let sampleRate = NaN;
    let startSample = NaN;
    let endSample = NaN;
    if (typeof timebase !== "object" || timebase === null || Array.isArray(timebase)) {
      errors.push("timebase must be an object with sampleRate, startSample and endSample");
    } else {
      const t = timebase as Record<string, unknown>;
      sampleRate = t.sampleRate as number;
      startSample = t.startSample as number;
      endSample = t.endSample as number;
      if (typeof sampleRate !== "number" || !Number.isFinite(sampleRate) || sampleRate <= 0) {
        errors.push("timebase.sampleRate must be a finite number > 0");
      }
      if (typeof startSample !== "number" || !Number.isInteger(startSample) || startSample < 0) {
        errors.push("timebase.startSample must be a non-negative integer");
      }
      if (typeof endSample !== "number" || !Number.isInteger(endSample) || endSample < 0) {
        errors.push("timebase.endSample must be a non-negative integer");
      } else if (Number.isInteger(startSample) && endSample <= startSample) {
        errors.push("timebase.endSample must be greater than timebase.startSample");
      }
    }

    // The seconds and the samples must describe the same stretch, to within one sample.
    if (
      Number.isFinite(startSeconds) && Number.isFinite(endSeconds) &&
      Number.isFinite(sampleRate) && sampleRate > 0 &&
      Number.isInteger(startSample) && Number.isInteger(endSample)
    ) {
      if (Math.abs(startSeconds * sampleRate - startSample) > SAMPLE_SLACK) {
        errors.push("interval.startSeconds and timebase.startSample disagree by more than one sample");
      }
      if (Math.abs(endSeconds * sampleRate - endSample) > SAMPLE_SLACK) {
        errors.push("interval.endSeconds and timebase.endSample disagree by more than one sample");
      }
    }

    if (f.channel !== undefined && (typeof f.channel !== "number" || !Number.isInteger(f.channel) || f.channel < 0)) {
      errors.push("channel must be a non-negative integer");
    }

    const evidence = f.evidence;
    if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) {
      errors.push("evidence must be an object of measurements");
    } else {
      for (const [key, value] of Object.entries(evidence)) {
        if (typeof value === "number") {
          if (!Number.isFinite(value)) errors.push(`evidence.${key} must be a finite number`);
        } else if (typeof value !== "string" && typeof value !== "boolean") {
          errors.push(`evidence.${key} must be a number, string or boolean`);
        }
      }
    }

    if (f.sourceRevision !== undefined && typeof f.sourceRevision !== "string") {
      errors.push("sourceRevision must be a string");
    }
    if (f.editRevision !== undefined && typeof f.editRevision !== "string") {
      errors.push("editRevision must be a string");
    }
  } catch (error) {
    return { ok: false, errors: [`finding could not be validated: ${String(error)}`] };
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, finding: input as Finding };
}

// Field order written out, so a finding serializes the same way whatever order its keys were built in.
const FINDING_FIELD_ORDER = [
  "id", "category", "severity", "interval", "timebase", "channel", "evidence", "sourceRevision", "editRevision",
] as const;

/** The finding as JSON text, with fields in a fixed order; any extra fields follow in their own order. */
export function serializeFinding(finding: Finding): string {
  const source = finding as unknown as Record<string, unknown>;
  const ordered: Record<string, unknown> = {};
  for (const key of FINDING_FIELD_ORDER) {
    if (key in source) ordered[key] = source[key];
  }
  for (const key of Object.keys(source)) {
    if (!(key in ordered)) ordered[key] = source[key];
  }
  return JSON.stringify(ordered);
}

/** Reads a finding back from JSON text; malformed JSON or an invalid finding is `{ ok: false }`, never a throw. */
export function parseFinding(text: string): FindingValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["finding is not valid JSON"] };
  }
  return validateFinding(parsed);
}

/** How long the finding lasts, in seconds. */
export function findingDurationSeconds(finding: Finding): number {
  return finding.interval.endSeconds - finding.interval.startSeconds;
}
