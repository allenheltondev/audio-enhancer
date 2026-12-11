// Mock proofreading for `npm run dev:mock`. The sample transcript is clean, so the mock first gives it
// a few typical Transcribe mistakes (including words split in two), and "proofreading" puts them
// right with the same rules the real worker follows: text changes, merges, originals kept. Two of the
// mistakes only the linked blog post's text can settle (see mockServices.ts), so they are fixed only
// when the recording is linked to it.
import type { Word } from "../api/types";

/** Sample word -> what the mock "Transcribe" heard instead. */
const MISHEARD: Record<string, { text: string; confidence: number }> = {
  "gear.": { text: "gere.", confidence: 0.52 },
  quiet: { text: "quite", confidence: 0.81 },
  steady: { text: "study", confidence: 0.74 },
};
/** Sample word -> the two pieces it is split into. */
const SPLIT: Record<string, [string, string]> = { "microphone,": ["micro", "phone,"] };
/** Mistakes the transcript alone gives no reason to doubt; the post's text does. */
const SCRIPT_MISHEARD: typeof MISHEARD = { trick: { text: "trek", confidence: 0.71 } };
const SCRIPT_SPLIT: typeof SPLIT = { "software.": ["soft", "ware."] };

/** The sample transcript as the mock's Transcribe returns it, with its seeded mistakes. */
export function withTranscribeMistakes(words: readonly Word[]): Word[] {
  return words.flatMap((word): Word[] => {
    const split = SPLIT[word.text] ?? SCRIPT_SPLIT[word.text];
    if (split) {
      const middle = Math.round(((word.start + word.end) / 2) * 1000) / 1000;
      return [{ ...word, text: split[0], end: middle, confidence: 0.61 }, { ...word, text: split[1], start: middle, confidence: 0.66 }];
    }
    const misheard = MISHEARD[word.text] ?? SCRIPT_MISHEARD[word.text];
    return [misheard ? { ...word, ...misheard } : { ...word }];
  });
}

/** What the mock's proofreading makes of Transcribe's words, with or without the linked post's text. */
export function mockProofread(raw: readonly Word[], { withScript = false } = {}): Word[] {
  const misheard = withScript ? { ...MISHEARD, ...SCRIPT_MISHEARD } : MISHEARD;
  const split = withScript ? { ...SPLIT, ...SCRIPT_SPLIT } : SPLIT;
  const fixes = new Map(Object.entries(misheard).map(([right, wrong]) => [wrong.text, right]));
  const joins = new Map(Object.entries(split).map(([right, [a, b]]) => [`${a} ${b}`, right]));
  const result: Word[] = [];
  for (let i = 0; i < raw.length; i++) {
    const word = raw[i]!;
    const next = raw[i + 1];
    const joined = next && joins.get(`${word.text} ${next.text}`);
    if (joined && next) {
      result.push({ ...word, text: joined, end: next.end, confidence: Math.min(word.confidence ?? 1, next.confidence ?? 1),
        original: `${word.text} ${next.text}` });
      i++;
    } else if (fixes.has(word.text)) {
      result.push({ ...word, text: fixes.get(word.text)!, original: word.text });
    } else {
      result.push({ ...word });
    }
  }
  return result;
}
