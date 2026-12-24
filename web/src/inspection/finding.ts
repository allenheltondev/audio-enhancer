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

/** A measured value backing a finding: numbers carry their unit in the key (peakDbfs, durationMs). */
export type EvidenceValue = number | string | boolean;

/** The revision context a scan runs against; stamped onto every finding it produces. */
export interface ScanContext {
  sourceRevision?: string;
  editRevision?: string;
}

/** A stable id for a finding, so rescans and dismissals can refer to the same interval. */
export function findingId(category: FindingCategory, channel: number | undefined, startSample: number, endSample: number): string {
  return `${category}:${channel ?? "all"}:${startSample}-${endSample}`;
}

const SEVERITIES: readonly string[] = ["low", "medium", "high"];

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
  evidence: Record<string, EvidenceValue>;
  sourceRevision?: string;
  editRevision?: string;
}

export type FindingResult = { ok: true; finding: Finding } | { ok: false; errors: string[] };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isSample = (v: unknown): v is number => isNum(v) && Number.isInteger(v) && v >= 0;

export function validateFinding(input: unknown): FindingResult {
  const errors: string[] = [];
  try {
    if (!isObj(input)) return { ok: false, errors: ["finding must be an object"] };
    const { id, category, severity, interval, timebase, channel, evidence, sourceRevision, editRevision } = input;

    if (typeof id !== "string" || id.length === 0) errors.push("id must be a non-empty string");
    if (typeof category !== "string" || !(FINDING_CATEGORIES as readonly string[]).includes(category))
      errors.push("unknown category");
    if (typeof severity !== "string" || !SEVERITIES.includes(severity)) errors.push("unknown severity");

    let intervalOk = false;
    if (!isObj(interval)) errors.push("interval must be an object");
    else if (!isNum(interval.startSeconds) || !isNum(interval.endSeconds))
      errors.push("interval seconds must be finite numbers");
    else if (interval.startSeconds < 0) errors.push("interval.startSeconds must be >= 0");
    else if (interval.endSeconds <= interval.startSeconds)
      errors.push("interval.endSeconds must be greater than startSeconds");
    else intervalOk = true;

    let timebaseOk = false;
    if (!isObj(timebase)) errors.push("timebase must be an object");
    else {
      let ok = true;
      if (!isNum(timebase.sampleRate) || timebase.sampleRate <= 0) {
        errors.push("timebase.sampleRate must be positive");
        ok = false;
      }
      if (!isSample(timebase.startSample) || !isSample(timebase.endSample)) {
        errors.push("timebase samples must be non-negative integers");
        ok = false;
      } else if (timebase.endSample <= timebase.startSample) {
        errors.push("timebase.endSample must be greater than startSample");
        ok = false;
      }
      timebaseOk = ok;
    }

    if (intervalOk && timebaseOk) {
      const iv = interval as { startSeconds: number; endSeconds: number };
      const tb = timebase as { sampleRate: number; startSample: number; endSample: number };
      const tol = 1 / tb.sampleRate + 1e-9;
      if (
        Math.abs(iv.startSeconds - tb.startSample / tb.sampleRate) > tol ||
        Math.abs(iv.endSeconds - tb.endSample / tb.sampleRate) > tol
      )
        errors.push("interval and timebase disagree by more than one sample");
    }

    if (channel !== undefined && !(isNum(channel) && Number.isInteger(channel) && channel >= 0))
      errors.push("channel must be a non-negative integer");

    if (!isObj(evidence)) errors.push("evidence must be an object");
    else
      for (const [k, v] of Object.entries(evidence)) {
        if (typeof v === "number") {
          if (!Number.isFinite(v)) errors.push(`evidence.${k} must be finite`);
        } else if (typeof v !== "string" && typeof v !== "boolean")
          errors.push(`evidence.${k} must be a number, string or boolean`);
      }

    if (sourceRevision !== undefined && typeof sourceRevision !== "string")
      errors.push("sourceRevision must be a string");
    if (editRevision !== undefined && typeof editRevision !== "string")
      errors.push("editRevision must be a string");

    if (errors.length) return { ok: false, errors };
    const f = input as unknown as Finding;
    const finding: Finding = {
      id: f.id,
      category: f.category,
      severity: f.severity,
      interval: { startSeconds: f.interval.startSeconds, endSeconds: f.interval.endSeconds },
      timebase: {
        sampleRate: f.timebase.sampleRate,
        startSample: f.timebase.startSample,
        endSample: f.timebase.endSample,
      },
      evidence: { ...f.evidence },
    };
    if (f.channel !== undefined) finding.channel = f.channel;
    if (f.sourceRevision !== undefined) finding.sourceRevision = f.sourceRevision;
    if (f.editRevision !== undefined) finding.editRevision = f.editRevision;
    return { ok: true, finding };
  } catch (e) {
    return { ok: false, errors: [`invalid finding: ${String(e)}`] };
  }
}

export function serializeFinding(finding: Finding): string {
  return JSON.stringify(finding);
}

export function parseFinding(text: string): FindingResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["malformed JSON"] };
  }
  return validateFinding(raw);
}

export function findingDurationSeconds(finding: Finding): number {
  return finding.interval.endSeconds - finding.interval.startSeconds;
}
