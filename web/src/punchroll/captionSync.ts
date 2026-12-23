export interface CaptionWord {
  text: string;
  start: number;
  end: number;
  speaker?: string;
}

export interface TakeWord {
  text: string;
  start: number;
  end: number;
}

export interface Interval {
  start: number;
  end: number;
}

export interface CaptionReplacement {
  id: string;
  original: Interval;
  trim: Interval;
  takeWords: TakeWord[];
  status: 'ready' | 'pending' | 'failed';
  revision?: number | string;
}

export interface CaptionSyncOptions {
  currentRevision?: number | string;
  inserts?: { at: number; duration: number }[];
}

export interface SyncedWord extends CaptionWord {
  source: 'original' | 'replacement';
  replacementId?: string;
}

export interface CaptionProblem {
  kind: 'overlap' | 'invalid-interval' | 'pending' | 'failed' | 'stale';
  message: string;
  replacementId?: string;
}

export interface CaptionSyncResult {
  status: 'ready' | 'pending' | 'failed' | 'stale';
  captionsReady: boolean;
  words: SyncedWord[];
  originalWords: CaptionWord[];
  problems: CaptionProblem[];
}

const validInterval = (i: Interval | undefined): boolean =>
  !!i && Number.isFinite(i.start) && Number.isFinite(i.end) && i.start >= 0 && i.end >= i.start;

const copyOriginal = (w: CaptionWord): CaptionWord => ({ ...w });

export function syncReplacementCaptions(
  words: CaptionWord[],
  replacements: CaptionReplacement[],
  options: CaptionSyncOptions = {}
): CaptionSyncResult {
  const originalWords = words.map(copyOriginal);
  const refuse = (status: CaptionSyncResult['status'], problems: CaptionProblem[]): CaptionSyncResult => ({
    status,
    captionsReady: false,
    words: words.map((w) => ({ ...w, source: 'original' as const })),
    originalWords,
    problems
  });

  const pending = replacements.filter((r) => r.status === 'pending');
  if (pending.length) {
    return refuse('pending', pending.map((r) => ({
      kind: 'pending', replacementId: r.id, message: `Transcription for replacement ${r.id} is still pending.`
    })));
  }
  const failed = replacements.filter((r) => r.status === 'failed');
  if (failed.length) {
    return refuse('failed', failed.map((r) => ({
      kind: 'failed', replacementId: r.id, message: `Transcription for replacement ${r.id} failed. Retry to update captions.`
    })));
  }
  const { currentRevision } = options;
  if (currentRevision !== undefined) {
    const stale = replacements.filter((r) => r.revision !== undefined && r.revision !== currentRevision);
    if (stale.length) {
      return refuse('stale', stale.map((r) => ({
        kind: 'stale', replacementId: r.id, message: `Replacement ${r.id} transcription is for an older revision.`
      })));
    }
  }

  const invalid = replacements.filter((r) => !validInterval(r.original) || !validInterval(r.trim));
  if (invalid.length) {
    return refuse('failed', invalid.map((r) => ({
      kind: 'invalid-interval', replacementId: r.id, message: `Replacement ${r.id} has an invalid interval.`
    })));
  }
  const sorted = [...replacements].sort((a, b) => a.original.start - b.original.start);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    if (cur.original.start < prev.original.end) {
      return refuse('failed', [{
        kind: 'overlap',
        replacementId: cur.id,
        message: `Replacements ${prev.id} and ${cur.id} overlap.`
      }]);
    }
  }
  const inserts = options.inserts ?? [];
  if (inserts.some((i) => !Number.isFinite(i.at) || !Number.isFinite(i.duration))) {
    return refuse('failed', [{ kind: 'invalid-interval', message: 'An insert has an invalid time.' }]);
  }

  // Offset applied to something at source time t that lies at or after the replaced intervals' end.
  const shiftAt = (t: number, self?: CaptionReplacement): number => {
    let shift = 0;
    for (const r of sorted) {
      if (r !== self && r.original.end <= t) {
        shift += (r.trim.end - r.trim.start) - (r.original.end - r.original.start);
      }
    }
    for (const ins of inserts) if (t >= ins.at) shift += ins.duration;
    return shift;
  };

  const out: SyncedWord[] = [];
  const push = (w: CaptionWord, start: number, end: number, extra: Partial<SyncedWord>) => {
    const shift = shiftAt(start);
    out.push({ ...w, ...extra, start: start + shift, end: end + shift } as SyncedWord);
  };

  for (const w of words) {
    let inside = false;
    const pieces: [number, number][] = [];
    let cursor = w.start;
    for (const r of sorted) {
      const { start: os, end: oe } = r.original;
      if (oe <= w.start || os >= w.end) continue;
      if (w.start >= os && w.end <= oe) { inside = true; break; }
      if (w.start < os && cursor < os) pieces.push([cursor, os]);
      cursor = Math.max(cursor, oe);
    }
    if (inside) continue;
    if (cursor < w.end) pieces.push([cursor, w.end]);
    for (const [s, e] of pieces) push(w, s, e, { source: 'original' });
  }

  for (const r of sorted) {
    const { start: os } = r.original;
    for (const tw of r.takeWords) {
      const s = Math.max(tw.start, r.trim.start);
      const e = Math.min(tw.end, r.trim.end);
      if (e < s) continue;
      const base = os - r.trim.start;
      out.push({
        text: tw.text,
        start: s + base + shiftAt(os, r),
        end: e + base + shiftAt(os, r),
        source: 'replacement',
        replacementId: r.id
      } as SyncedWord);
    }
  }

  out.sort((a, b) => a.start - b.start || a.end - b.end);
  return { status: 'ready', captionsReady: true, words: out, originalWords, problems: [] };
}
