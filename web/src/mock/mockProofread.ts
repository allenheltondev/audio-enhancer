// Mock proofreading for `npm run dev:mock`. The sample transcript is clean, so the mock first gives it
// a few typical Transcribe mistakes (including one word split in two), and "proofreading" puts them
// right with the same rules the real worker follows: text changes, one merge, originals kept.
import type { Word } from "../api/types";

/** Sample word -> what the mock "Transcribe" heard instead. */
const MISHEARD: Record<string, { text: string; confidence: number }> = {
  "gear.": { text: "gere.", confidence: 0.52 },
  quiet: { text: "quite", confidence: 0.81 },
  steady: { text: "study", confidence: 0.74 },
};
/** Sample word -> the two pieces it is split into. */
const SPLIT: Record<string, [string, string]> = { "microphone,": ["micro", "phone,"] };

/** The sample transcript as the mock's Transcribe returns it, with its seeded mistakes. */
export function withTranscribeMistakes(words: readonly Word[]): Word[] {
  return words.flatMap((word): Word[] => {
    const split = SPLIT[word.text];
    if (split) {
      const middle = Math.round(((word.start + word.end) / 2) * 1000) / 1000;
      return [{ ...word, text: split[0], end: middle, confidence: 0.61 }, { ...word, text: split[1], start: middle, confidence: 0.66 }];
    }
    const misheard = MISHEARD[word.text];
    return [misheard ? { ...word, ...misheard } : { ...word }];
  });
}

/** What the mock's proofreading makes of Transcribe's words. */
export function mockProofread(raw: readonly Word[]): Word[] {
  const fixes = new Map(Object.entries(MISHEARD).map(([right, wrong]) => [wrong.text, right]));
  const joins = new Map(Object.entries(SPLIT).map(([right, [a, b]]) => [`${a} ${b}`, right]));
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
