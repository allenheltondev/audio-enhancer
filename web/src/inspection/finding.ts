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

export const FINDING_SEVERITIES = ["low", "medium", "high"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export interface Finding {
  id: string;
  category: FindingCategory;
  severity: FindingSeverity;
  /** Source time in seconds, end exclusive. */
  interval: { startSeconds: number; endSeconds: number };
  /** Sample positions, end exclusive. */
  timebase: { sampleRate: number; startSample: number; endSample: number };
  /** Zero-based channel index. */
  channel?: number;
  evidence: Record<string, number | string | boolean>;
  sourceRevision?: string;
  editRevision?: string;
}

export type FindingResult = { ok: true; finding: Finding } | { ok: false; errors: string[] };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const isSampleIndex = (v: unknown): v is number => isNum(v) && Number.isInteger(v) && v >= 0;

export function validateFinding(input: unknown): FindingResult {
  const errors: string[] = [];
  if (!isObject(input)) return { ok: false, errors: ["finding must be an object"] };

  if (typeof input.id !== "string" || input.id.length === 0) errors.push("id must be a non-empty string");
  if (!(FINDING_CATEGORIES as readonly unknown[]).includes(input.category)) errors.push("unknown category");
  if (!(FINDING_SEVERITIES as readonly unknown[]).includes(input.severity)) errors.push("unknown severity");

  let intervalOk = false;
  const interval = input.interval;
  if (!isObject(interval)) {
    errors.push("interval must be an object");
  } else if (!isNum(interval.startSeconds) || !isNum(interval.endSeconds)) {
    errors.push("interval seconds must be finite numbers");
  } else if (interval.startSeconds < 0) {
    errors.push("interval.startSeconds must be >= 0");
  } else if (interval.endSeconds <= interval.startSeconds) {
    errors.push("interval.endSeconds must be greater than startSeconds");
  } else {
    intervalOk = true;
  }

  let timebaseOk = false;
  const tb = input.timebase;
  if (!isObject(tb)) {
    errors.push("timebase must be an object");
  } else {
    timebaseOk = true;
    if (!isNum(tb.sampleRate) || tb.sampleRate <= 0) {
      errors.push("timebase.sampleRate must be a positive number");
      timebaseOk = false;
    }
    if (!isSampleIndex(tb.startSample) || !isSampleIndex(tb.endSample)) {
      errors.push("timebase samples must be non-negative integers");
      timebaseOk = false;
    } else if (tb.endSample <= tb.startSample) {
      errors.push("timebase.endSample must be greater than startSample");
      timebaseOk = false;
    }
  }

  if (intervalOk && timebaseOk) {
    const i = interval as { startSeconds: number; endSeconds: number };
    const t = tb as { sampleRate: number; startSample: number; endSample: number };
    if (Math.abs(i.startSeconds * t.sampleRate - t.startSample) > 1) {
      errors.push("interval.startSeconds disagrees with timebase.startSample");
    }
    if (Math.abs(i.endSeconds * t.sampleRate - t.endSample) > 1) {
      errors.push("interval.endSeconds disagrees with timebase.endSample");
    }
  }

  if (input.channel !== undefined && !(isNum(input.channel) && Number.isInteger(input.channel) && input.channel >= 0)) {
    errors.push("channel must be a non-negative integer");
  }

  if (!isObject(input.evidence)) {
    errors.push("evidence must be an object");
  } else {
    for (const [k, v] of Object.entries(input.evidence)) {
      if (typeof v === "number") {
        if (!Number.isFinite(v)) errors.push(`evidence.${k} must be finite`);
      } else if (typeof v !== "string" && typeof v !== "boolean") {
        errors.push(`evidence.${k} must be a number, string or boolean`);
      }
    }
  }

  for (const key of ["sourceRevision", "editRevision"] as const) {
    if (input[key] !== undefined && typeof input[key] !== "string") errors.push(`${key} must be a string`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, finding: input as unknown as Finding };
}

export function serializeFinding(finding: Finding): string {
  return JSON.stringify(finding);
}

export function parseFinding(text: string): FindingResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["invalid JSON"] };
  }
  return validateFinding(raw);
}

export function findingDurationSeconds(finding: Finding): number {
  return finding.interval.endSeconds - finding.interval.startSeconds;
}
