export interface CaptionWord {
  text: string;
  start: number;
  end: number;
  speaker?: string;
}

export interface SyncedWord extends CaptionWord {
  source: 'original' | 'replacement';
  replacementId?: string;
}

export interface TakeWord {
  text: string;
  start: number;
  end: number;
}

export interface Replacement {
  id: string;
  original: { start: number; end: number };
  trim: { start: number; end: number };
  takeWords: TakeWord[];
  status: 'ready' | 'pending' | 'failed';
  revision?: number;
}

export interface SyncOptions {
  currentRevision?: number;
  /** Inserted silence, in source seconds: words starting at/after `at` shift by `duration`. */
  inserts?: { at: number; duration: number }[];
}

export interface SyncProblem {
  kind: 'overlap' | 'invalid-interval' | 'failed' | 'pending' | 'stale';
  message: string;
  replacementId?: string;
}

export interface SyncResult {
  status: 'ready' | 'pending' | 'failed' | 'stale';
  captionsReady: boolean;
  words: SyncedWord[];
  originalWords: CaptionWord[];
  problems: SyncProblem[];
}

const validInterval = (i: { start: number; end: number } | undefined): boolean =>
  !!i && Number.isFinite(i.start) && Number.isFinite(i.end) && i.start >= 0 && i.end > i.start;

const validTrim = (i: { start: number; end: number } | undefined): boolean =>
  !!i && Number.isFinite(i.start) && Number.isFinite(i.end) && i.start >= 0 && i.end >= i.start;

export function syncReplacementCaptions(
  words: CaptionWord[],
  replacements: Replacement[],
  options: SyncOptions = {}
): SyncResult {
  const originalWords = words.map((w) => ({ ...w }));
  const refuse = (status: SyncResult['status'], problems: SyncProblem[]): SyncResult => ({
    status,
    captionsReady: false,
    words: originalWords.map((w) => ({ ...w, source: 'original' as const })),
    originalWords,
    problems
  });

  const reps = [...replacements].sort((a, b) => a.original.start - b.original.start);

  const invalid: SyncProblem[] = [];
  for (const r of reps) {
    if (!validInterval(r.original) || !validTrim(r.trim)) {
      invalid.push({ kind: 'invalid-interval', message: `Replacement ${r.id} has an invalid interval.`, replacementId: r.id });
    }
  }
  if (invalid.length) return refuse('failed', invalid);
  for (let i = 1; i < reps.length; i++) {
    const prev = reps[i - 1]!;
    const cur = reps[i]!;
    if (cur.original.start < prev.original.end) {
      return refuse('failed', [
        { kind: 'overlap', message: `Replacements ${prev.id} and ${cur.id} overlap.`, replacementId: cur.id }
      ]);
    }
  }

  const { currentRevision } = options;
  if (currentRevision !== undefined) {
    const stale = reps.filter((r) => r.revision !== undefined && r.revision !== currentRevision);
    if (stale.length) {
      return refuse('stale', stale.map((r) => ({
        kind: 'stale' as const,
        message: `Transcription for ${r.id} is for an older revision; captions were not updated.`,
        replacementId: r.id
      })));
    }
  }

  const failed = reps.filter((r) => r.status === 'failed');
  if (failed.length) {
    return refuse('failed', failed.map((r) => ({
      kind: 'failed' as const,
      message: `Transcription failed for ${r.id}. Retry to update captions.`,
      replacementId: r.id
    })));
  }
  const pending = reps.filter((r) => r.status === 'pending');
  if (pending.length) {
    return refuse('pending', pending.map((r) => ({
      kind: 'pending' as const,
      message: `Transcription for ${r.id} is still pending.`,
      replacementId: r.id
    })));
  }

  const inserts = options.inserts ?? [];
  const deltaOf = (r: Replacement) => r.trim.end - r.trim.start - (r.original.end - r.original.start);
  const insertShift = (t: number) => inserts.reduce((s, i) => (i.at <= t ? s + i.duration : s), 0);
  const replShift = (t: number) => reps.reduce((s, r) => (r.original.end <= t ? s + deltaOf(r) : s), 0);

  const out: SyncedWord[] = [];

  for (const w of words) {
    // Subtract each replaced interval from the word; whole-inside words vanish.
    let pieces: [number, number][] = [[w.start, w.end]];
    for (const r of reps) {
      const next: [number, number][] = [];
      for (const [s, e] of pieces) {
        if (e <= r.original.start || s >= r.original.end) {
          // zero-length words exactly at a boundary stay outside unless inside the interval
          next.push([s, e]);
        } else {
          if (s < r.original.start) next.push([s, r.original.start]);
          if (e > r.original.end) next.push([r.original.end, e]);
        }
      }
      pieces = next;
    }
    for (const [s, e] of pieces) {
      const shift = replShift(s) + insertShift(w.start);
      out.push({ ...w, start: s + shift, end: e + shift, source: 'original' });
    }
  }

  for (const r of reps) {
    const base = r.original.start + replShift(r.original.start) + insertShift(r.original.start);
    for (const t of r.takeWords) {
      const s = Math.max(t.start, r.trim.start);
      const e = Math.min(t.end, r.trim.end);
      if (!(e > s)) continue;
      out.push({
        text: t.text,
        start: base + (s - r.trim.start),
        end: base + (e - r.trim.start),
        source: 'replacement',
        replacementId: r.id
      });
    }
  }

  out.sort((a, b) => a.start - b.start || a.end - b.end);
  return { status: 'ready', captionsReady: true, words: out, originalWords, problems: [] };
}
