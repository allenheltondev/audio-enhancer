export interface CaptionWord {
  text: string;
  start: number;
  end: number;
  speaker?: string;
}

export interface Interval {
  start: number;
  end: number;
}

export interface TakeWord {
  text: string;
  start: number;
  end: number;
}

export interface CaptionReplacement {
  id: string;
  original: Interval;
  trim: Interval;
  takeWords: TakeWord[];
  status: "ready" | "pending" | "failed";
  revision?: number;
}

export interface CaptionInsert {
  at: number;
  duration: number;
}

export interface CaptionSyncOptions {
  currentRevision?: number;
  inserts?: CaptionInsert[];
}

export interface OutputCaptionWord extends CaptionWord {
  source: "original" | "replacement";
  replacementId?: string;
}

export interface CaptionProblem {
  kind: "overlap" | "invalid-interval" | "pending" | "failed" | "stale";
  message: string;
  replacementId?: string;
}

export interface CaptionSyncResult {
  status: "ready" | "pending" | "failed" | "stale";
  captionsReady: boolean;
  words: OutputCaptionWord[];
  originalWords: CaptionWord[];
  problems: CaptionProblem[];
}

const validInterval = (i: Interval | undefined): i is Interval =>
  !!i && Number.isFinite(i.start) && Number.isFinite(i.end) && i.start >= 0 && i.end >= i.start;

export function syncReplacementCaptions(
  words: CaptionWord[],
  replacements: CaptionReplacement[],
  options: CaptionSyncOptions = {},
): CaptionSyncResult {
  const originalWords = words.map((w) => ({ ...w }));
  const refuse = (status: CaptionSyncResult["status"], problems: CaptionProblem[]): CaptionSyncResult => ({
    status,
    captionsReady: false,
    words: words.map((w) => ({ ...w, source: "original" as const })),
    originalWords,
    problems,
  });

  const invalid: CaptionProblem[] = [];
  for (const r of replacements) {
    if (!validInterval(r.original) || !validInterval(r.trim) || r.original.end === r.original.start) {
      invalid.push({ kind: "invalid-interval", message: `Replacement ${r.id} has an invalid interval.`, replacementId: r.id });
    }
  }
  if (invalid.length) return refuse("failed", invalid);

  const sorted = [...replacements].sort((a, b) => a.original.start - b.original.start);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (prev && cur && cur.original.start < prev.original.end) {
      return refuse("failed", [
        { kind: "overlap", message: `Replacements ${prev.id} and ${cur.id} overlap.`, replacementId: cur.id },
      ]);
    }
  }

  const { currentRevision } = options;
  if (currentRevision !== undefined) {
    const stale = replacements.filter((r) => r.revision !== undefined && r.revision !== currentRevision);
    if (stale.length) {
      return refuse(
        "stale",
        stale.map((r) => ({
          kind: "stale" as const,
          message: `Transcription for ${r.id} is for an older revision and was ignored.`,
          replacementId: r.id,
        })),
      );
    }
  }

  const pending = replacements.filter((r) => r.status === "pending");
  if (pending.length) {
    return refuse(
      "pending",
      pending.map((r) => ({
        kind: "pending" as const,
        message: `Transcription for ${r.id} is still pending.`,
        replacementId: r.id,
      })),
    );
  }
  const failed = replacements.filter((r) => r.status === "failed");
  if (failed.length) {
    return refuse(
      "failed",
      failed.map((r) => ({
        kind: "failed" as const,
        message: `Transcription for ${r.id} failed. Retry to update captions.`,
        replacementId: r.id,
      })),
    );
  }

  const inserts = options.inserts ?? [];
  const delta = (r: CaptionReplacement) => r.trim.end - r.trim.start - (r.original.end - r.original.start);
  // Output time for a source time t.
  const shift = (t: number) => {
    let d = 0;
    for (const r of sorted) if (r.original.end <= t) d += delta(r);
    for (const ins of inserts) if (ins.at <= t) d += ins.duration;
    return t + d;
  };

  const out: OutputCaptionWord[] = [];
  const keep = (w: CaptionWord, start: number, end: number) => {
    const s = shift(start);
    out.push({ ...w, start: s, end: s + (end - start), source: "original" });
  };

  for (const w of words) {
    const hit = sorted.find((r) => w.start >= r.original.start && w.end <= r.original.end && !(w.start === w.end && w.start === r.original.end));
    if (hit) continue;
    let pieces: Interval[] = [{ start: w.start, end: w.end }];
    for (const r of sorted) {
      const next: Interval[] = [];
      for (const p of pieces) {
        if (p.end <= r.original.start || p.start >= r.original.end) {
          next.push(p);
          continue;
        }
        if (p.start < r.original.start) next.push({ start: p.start, end: r.original.start });
        if (p.end > r.original.end) next.push({ start: r.original.end, end: p.end });
      }
      pieces = next;
    }
    for (const p of pieces) keep(w, p.start, p.end);
  }

  for (const r of sorted) {
    const base = shift(r.original.start);
    for (const t of r.takeWords) {
      const s = Math.max(t.start, r.trim.start);
      const e = Math.min(t.end, r.trim.end);
      if (e < s || (e === s && t.end !== t.start)) continue;
      out.push({
        text: t.text,
        start: base + (s - r.trim.start),
        end: base + (e - r.trim.start),
        source: "replacement",
        replacementId: r.id,
      });
    }
  }

  out.sort((a, b) => a.start - b.start || a.end - b.end);
  return { status: "ready", captionsReady: true, words: out, originalWords, problems: [] };
}
