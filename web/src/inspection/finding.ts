// Finding schema for audio inspection (#18): category, source-time interval, sample
// timebase, severity, measured evidence, source/edit revision. Plain JSON-safe data.
export const FINDING_CATEGORIES = ["clipping","level-change","silence","noise","abrupt-edit","pace","repeated-phrase"] as const;
export type FindingCategory = typeof FINDING_CATEGORIES[number];
export type FindingSeverity = "low" | "medium" | "high";
export interface Finding {
  id: string; category: FindingCategory; severity: FindingSeverity;
  interval: { startSeconds: number; endSeconds: number };
  timebase: { sampleRate: number; startSample: number; endSample: number };
  channel?: number;
  evidence: Record<string, number|string|boolean>;
  sourceRevision?: string; editRevision?: string;
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function validateFinding(input: unknown): { ok: true; finding: Finding } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isObj(input)) return { ok: false, errors: ["finding must be an object"] };
  if (typeof input.id !== "string" || input.id.length === 0) errors.push("id must be a non-empty string");
  if (!(FINDING_CATEGORIES as readonly string[]).includes(input.category as string)) errors.push("unknown category");
  if (!["low","medium","high"].includes(input.severity as string)) errors.push("unknown severity");
  const iv = isObj(input.interval) ? input.interval : {};
  if (!fin(iv.startSeconds) || !fin(iv.endSeconds) || (iv.startSeconds as number) < 0 || (iv.endSeconds as number) <= (iv.startSeconds as number))
    errors.push("interval must satisfy 0 <= startSeconds < endSeconds");
  const tb = isObj(input.timebase) ? input.timebase : {};
  const rateOk = fin(tb.sampleRate) && (tb.sampleRate as number) > 0;
  if (!rateOk) errors.push("timebase.sampleRate must be positive");
  if (!Number.isInteger(tb.startSample) || !Number.isInteger(tb.endSample) ||
      (tb.startSample as number) < 0 || (tb.endSample as number) <= (tb.startSample as number))
    errors.push("timebase samples must satisfy 0 <= startSample < endSample (integers)");
  if (rateOk && fin(iv.startSeconds) && fin(iv.endSeconds) && Number.isInteger(tb.startSample) && Number.isInteger(tb.endSample)) {
    const tol = 1 / (tb.sampleRate as number) + 1e-9;
    if (Math.abs((tb.startSample as number)/(tb.sampleRate as number) - (iv.startSeconds as number)) > tol ||
        Math.abs((tb.endSample as number)/(tb.sampleRate as number) - (iv.endSeconds as number)) > tol)
      errors.push("interval and timebase disagree by more than one sample");
  }
  if (input.channel !== undefined && (!Number.isInteger(input.channel) || (input.channel as number) < 0))
    errors.push("channel must be a non-negative integer");
  if (!isObj(input.evidence)) errors.push("evidence must be an object");
  else for (const [k,v] of Object.entries(input.evidence))
    if (!(typeof v === "string" || typeof v === "boolean" || fin(v))) errors.push(`evidence.${k} must be a finite number, string, or boolean`);
  for (const k of ["sourceRevision","editRevision"] as const)
    if (input[k] !== undefined && typeof input[k] !== "string") errors.push(`${k} must be a string`);
  if (errors.length) return { ok: false, errors };
  return { ok: true, finding: JSON.parse(JSON.stringify(input)) as Finding };
}
export function serializeFinding(finding: Finding): string { return JSON.stringify(finding); }
export function parseFinding(text: string): { ok: true; finding: Finding } | { ok: false; errors: string[] } {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { ok: false, errors: ["not valid JSON"] }; }
  return validateFinding(parsed);
}
export function findingDurationSeconds(finding: Finding): number {
  return finding.interval.endSeconds - finding.interval.startSeconds;
}
