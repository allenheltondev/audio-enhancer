export const FINDING_CATEGORIES = [
  'clipping',
  'level-change',
  'silence',
  'noise',
  'abrupt-edit',
  'pace',
  'repeated-phrase',
] as const;

export type FindingCategory = (typeof FINDING_CATEGORIES)[number];
export type FindingSeverity = 'low' | 'medium' | 'high';

const SEVERITIES: readonly string[] = ['low', 'medium', 'high'];

export interface Finding {
  id: string;
  category: FindingCategory;
  severity: FindingSeverity;
  /** Source time in seconds, end exclusive. */
  interval: { startSeconds: number; endSeconds: number };
  /** Sample range at sampleRate, end exclusive. */
  timebase: { sampleRate: number; startSample: number; endSample: number };
  /** Zero-based channel. */
  channel?: number;
  evidence: Record<string, number | string | boolean>;
  sourceRevision?: string;
  editRevision?: string;
}

export type FindingResult = { ok: true; finding: Finding } | { ok: false; errors: string[] };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isSampleIndex = (v: unknown): v is number => isNum(v) && Number.isInteger(v) && v >= 0;

export function validateFinding(input: unknown): FindingResult {
  const errors: string[] = [];
  try {
    if (!isObject(input)) return { ok: false, errors: ['finding must be an object'] };

    if (typeof input.id !== 'string' || input.id.length === 0) errors.push('id must be a non-empty string');
    if (typeof input.category !== 'string' || !(FINDING_CATEGORIES as readonly string[]).includes(input.category)) {
      errors.push('unknown category');
    }
    if (typeof input.severity !== 'string' || !SEVERITIES.includes(input.severity)) errors.push('unknown severity');

    let intervalOk = false;
    const iv = input.interval;
    if (!isObject(iv)) {
      errors.push('interval must be an object');
    } else if (!isNum(iv.startSeconds) || !isNum(iv.endSeconds)) {
      errors.push('interval seconds must be finite numbers');
    } else if (iv.startSeconds < 0) {
      errors.push('interval.startSeconds must be >= 0');
    } else if (iv.endSeconds <= iv.startSeconds) {
      errors.push('interval.endSeconds must be greater than startSeconds');
    } else {
      intervalOk = true;
    }

    let timebaseOk = false;
    const tb = input.timebase;
    if (!isObject(tb)) {
      errors.push('timebase must be an object');
    } else {
      let ok = true;
      if (!isNum(tb.sampleRate) || tb.sampleRate <= 0) {
        errors.push('timebase.sampleRate must be positive');
        ok = false;
      }
      if (!isSampleIndex(tb.startSample) || !isSampleIndex(tb.endSample)) {
        errors.push('timebase samples must be non-negative integers');
        ok = false;
      } else if (tb.endSample <= tb.startSample) {
        errors.push('timebase.endSample must be greater than startSample');
        ok = false;
      }
      timebaseOk = ok;
    }

    if (intervalOk && timebaseOk) {
      const iv2 = iv as { startSeconds: number; endSeconds: number };
      const tb2 = tb as { sampleRate: number; startSample: number; endSample: number };
      const tol = 1 / tb2.sampleRate + 1e-9;
      if (
        Math.abs(iv2.startSeconds - tb2.startSample / tb2.sampleRate) > tol ||
        Math.abs(iv2.endSeconds - tb2.endSample / tb2.sampleRate) > tol
      ) {
        errors.push('interval and timebase disagree by more than one sample');
      }
    }

    if (input.channel !== undefined && !(isNum(input.channel) && Number.isInteger(input.channel) && input.channel >= 0)) {
      errors.push('channel must be a non-negative integer');
    }

    if (!isObject(input.evidence)) {
      errors.push('evidence must be an object');
    } else {
      for (const [k, v] of Object.entries(input.evidence)) {
        if (typeof v === 'number') {
          if (!Number.isFinite(v)) errors.push(`evidence.${k} must be finite`);
        } else if (typeof v !== 'string' && typeof v !== 'boolean') {
          errors.push(`evidence.${k} must be a number, string or boolean`);
        }
      }
    }

    for (const key of ['sourceRevision', 'editRevision'] as const) {
      if (input[key] !== undefined && typeof input[key] !== 'string') errors.push(`${key} must be a string`);
    }

    if (errors.length > 0) return { ok: false, errors };

    const ivr = iv as { startSeconds: number; endSeconds: number };
    const tbr = tb as { sampleRate: number; startSample: number; endSample: number };
    const finding: Finding = {
      id: input.id as string,
      category: input.category as FindingCategory,
      severity: input.severity as FindingSeverity,
      interval: { startSeconds: ivr.startSeconds, endSeconds: ivr.endSeconds },
      timebase: { sampleRate: tbr.sampleRate, startSample: tbr.startSample, endSample: tbr.endSample },
      evidence: { ...(input.evidence as Finding['evidence']) },
    };
    if (input.channel !== undefined) finding.channel = input.channel as number;
    if (input.sourceRevision !== undefined) finding.sourceRevision = input.sourceRevision as string;
    if (input.editRevision !== undefined) finding.editRevision = input.editRevision as string;
    return { ok: true, finding };
  } catch {
    return { ok: false, errors: ['finding could not be validated'] };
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
    return { ok: false, errors: ['invalid JSON'] };
  }
  return validateFinding(raw);
}

export function findingDurationSeconds(finding: Finding): number {
  return finding.interval.endSeconds - finding.interval.startSeconds;
}
