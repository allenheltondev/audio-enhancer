import { describe, expect, it } from "vitest";
import type { Insert, Word } from "../api/types";
import { syncReplacementCaptions, type CaptionReplacement, type Span } from "./captionSync";

const w = (text: string, start: number, end: number, speaker?: string): Word => ({ text, start, end, ...(speaker ? { speaker } : {}) });
const words = [w("We", 0, 0.4), w("ship", 1, 1.5), w("on", 2, 2.4), w("Friday,", 3, 3.6), w("never", 4, 4.5), w("Monday.", 5, 5.6)];

/** A transcribed take: `original` and `trim` as [start, end], its words as [text, start, end]. */
const take = (id: string, original: [number, number], trim: [number, number], takeWords: [string, number, number][] = [],
  rest: Partial<CaptionReplacement> = {}): CaptionReplacement => ({
  id, original: { start: original[0], end: original[1] }, trim: { start: trim[0], end: trim[1] },
  takeWords: takeWords.map(([text, start, end]) => ({ text, start, end })), status: "ready", ...rest,
});
/** The captions as [text, start, end]. */
const timed = (replacements: CaptionReplacement[], inserts?: Insert[], from: readonly Word[] = words) => {
  const sync = syncReplacementCaptions(from, replacements, { inserts });
  expect(sync).toMatchObject({ status: "ready", captionsReady: true, problems: [] });
  return sync.words.map(({ text, start, end }) => [text, start, end]);
};

describe("replacement words", () => {
  it("take the passage's place, and what follows moves by the difference in length", () => {
    // "ship on" (2 s) becomes 2.5 s of the take.
    const longer = take("r1", [1, 3], [1, 3.5], [["deploy", 1, 1.4], ["everything", 1.5, 2.2], ["on", 2.4, 2.6]]);
    expect(timed([longer])).toEqual([
      ["We", 0, 0.4], ["deploy", 1, 1.4], ["everything", 1.5, 2.2], ["on", 2.4, 2.6], ["Friday,", 3.5, 4.1], ["never", 4.5, 5], ["Monday.", 5.5, 6.1],
    ]);
    expect(syncReplacementCaptions(words, [longer]).words.slice(0, 2)).toEqual([
      { text: "We", start: 0, end: 0.4, source: "original" }, { text: "deploy", start: 1, end: 1.4, source: "replacement", replacementId: "r1" },
    ]);
  });
  it("are the ones inside the trim, and one the trim splits is cut back to it", () => {
    const trimmed = take("r1", [1, 2], [0.3, 1], [["Um,", 0, 0.2], ["so", 0.2, 0.5], ["we", 0.6, 0.8], ["wait", 0.9, 1.3], ["no", 1, 1.2]]);
    expect(timed([trimmed]).slice(0, 5)).toEqual([["We", 0, 0.4], ["so", 1, 1.2], ["we", 1.3, 1.5], ["wait", 1.6, 1.7], ["on", 1.7, 2.1]]);
  });
  it("leave what is outside the passage of an original word at its edge", () => {
    // From inside "ship" to inside "Friday,".
    expect(timed([take("r1", [1.2, 3.3], [0, 1.1], [["deploy", 0, 0.9]])])).toEqual([
      ["We", 0, 0.4], ["ship", 1, 1.2], ["deploy", 1.2, 2.1], ["Friday,", 2.3, 2.6], ["never", 3, 3.5], ["Monday.", 4, 4.6],
    ]);
  });
  it("end the word a passage starts in the middle of; if nothing is said there, the word goes on", () => {
    const long = [w("so", 0, 3), w("yes", 4, 5)];
    expect(timed([take("r1", [1, 2], [0, 0.5], [["what", 0, 0.5]])], [], long)).toEqual([["so", 0, 1], ["what", 1, 1.5], ["yes", 3.5, 4.5]]);
    expect(timed([take("r1", [1, 2], [0, 0.5])], [], long)).toEqual([["so", 0, 2.5], ["yes", 3.5, 4.5]]);
  });
  it("only allow for rounding when telling what is inside", () => {
    const rounded = [w("a", 0.9996, 1.4), w("b", 1.5, 2.0004), w("c", 2.0004, 2.5)];
    expect(timed([take("r1", [1, 2], [0, 1], [["x", 0, 1]])], [], rounded)).toEqual([["x", 1, 2], ["c", 2, 2.5]]);
  });
  it("speak with the voice they replace, not with a label from the take's own transcription", () => {
    const two = [w("Hi", 0, 0.5, "spk_0"), w("there", 1, 1.5, "spk_1"), w("you", 2, 2.5, "spk_0")];
    const said = { ...take("r1", [0.9, 1.9], [0, 1]), takeWords: [w("folks", 0, 0.5, "spk_0")] };
    expect(syncReplacementCaptions(two, [said]).words.map((x) => [x.text, x.speaker])).toEqual([["Hi", "spk_0"], ["folks", "spk_1"], ["you", "spk_0"]]);
    const after = take("r1", [2.6, 3], [0, 1], [["bye", 0, 0.5]]);
    expect(syncReplacementCaptions(two, [after]).words.map((x) => x.speaker)).toEqual(["spk_0", "spk_1", "spk_0", "spk_0"]);
    expect("speaker" in syncReplacementCaptions(words, [said]).words[1]!).toBe(false); // no speakers told apart: none made up
  });
  it("keep what else is known of the original words", () => {
    const corrected: Word = { text: "Friday,", start: 3, end: 3.6, confidence: 0.4, speaker: "spk_0", original: "fry day," };
    expect(syncReplacementCaptions([corrected], [take("r1", [1, 2], [0, 0.5])]).words).toEqual([{ ...corrected, start: 2.5, end: 3.1, source: "original" }]);
  });
});

describe("two replacements", () => {
  const longer = take("r1", [1, 2], [0.25, 2], [["really", 0.25, 0.75], ["ship", 1, 1.5]]); // 1 s becomes 1.75 s
  const shorter = take("r2", [3, 5], [1, 1.5], [["today,", 1, 1.5]]); // 2 s become 0.5 s
  const both = [["We", 0, 0.4], ["really", 1, 1.5], ["ship", 1.75, 2.25], ["on", 2.75, 3.15], ["today,", 3.75, 4.25], ["Monday.", 4.25, 4.85]];

  it("of different lengths add up, whichever was made first", () => {
    expect(timed([longer, shorter])).toEqual(both);
    expect(timed([shorter, longer])).toEqual(both);
  });
  it("may touch", () => {
    const next = take("r2", [2, 3], [0, 0.5], [["every", 0, 0.5]]);
    expect(timed([longer, next]).slice(1, 5)).toEqual([["really", 1, 1.5], ["ship", 1.75, 2.25], ["every", 2.75, 3.25], ["Friday,", 3.25, 3.85]]);
    // A word that starts in the first and outlasts the second is heard after both.
    expect(timed([longer, next], [], [w("so", 1.5, 3.4)])).toEqual([["really", 1, 1.5], ["ship", 1.75, 2.25], ["every", 2.75, 3.25], ["so", 3.25, 3.65]]);
  });
  it("name the replacement each word is from", () => {
    expect(syncReplacementCaptions(words, [longer, shorter]).words.map((x) => x.replacementId)).toEqual([undefined, "r1", "r1", undefined, "r2", undefined]);
  });
});

describe("a deleted passage", () => {
  it("is what an empty take leaves: its words go and the rest closes up", () => {
    expect(timed([take("r1", [1, 3], [0, 0])])).toEqual([["We", 0, 0.4], ["Friday,", 1, 1.6], ["never", 2, 2.5], ["Monday.", 3, 3.6]]);
    expect(timed([take("r1", [1, 3], [2, 2], [["gone", 0, 4]])])).toEqual(timed([take("r1", [1, 3], [0, 0])]));
  });
  it("at the very start leaves the next word at exactly 0", () => {
    // 0.9 - 0.3 - 0.6 is a hair under 0 in floating point.
    const deleted = [take("r1", [0, 0.3], [0, 0]), take("r2", [0.3, 0.9], [0, 0])];
    expect(timed(deleted, [], [w("um", 0.1, 0.2), w("er", 0.4, 0.8), w("so", 0.9, 1.2)])).toEqual([["so", 0, 0.3]]);
  });
});

describe("added pauses", () => {
  const replaced = take("r1", [1, 3], [0, 2.5], [["deploy", 0, 0.4], ["on", 0.5, 0.7]]);

  it("move what comes at or after them, the words of a take too", () => {
    expect(timed([replaced], [{ at: 0.7, duration: 2 }, { at: 5, duration: 1 }])).toEqual([
      ["We", 0, 0.4], ["deploy", 3, 3.4], ["on", 3.5, 3.7], ["Friday,", 5.5, 6.1], ["never", 6.5, 7], ["Monday.", 8.5, 9.1],
    ]);
    expect(timed([], [{ at: 4, duration: 0.5 }]).slice(3)).toEqual([["Friday,", 3, 3.6], ["never", 4.5, 5], ["Monday.", 5.5, 6.1]]);
  });
  it("play before the take where it starts, after it where it ends, and not at all inside: that audio is gone", () => {
    const pauses = [{ at: 3, duration: 0.25 }, { at: 1, duration: 0.5 }, { at: 2.2, duration: 5 }]; // the list need not be sorted
    expect(timed([replaced], pauses)).toEqual([
      ["We", 0, 0.4], ["deploy", 1.5, 1.9], ["on", 2, 2.2], ["Friday,", 4.25, 4.85], ["never", 5.25, 5.75], ["Monday.", 6.25, 6.85],
    ]);
  });
  it("do not stretch the word that ends right before them", () => {
    expect(timed([], [{ at: 1, duration: 0.5 }], [w("a", 0, 1), w("b", 1, 2)])).toEqual([["a", 0, 1], ["b", 1.5, 2.5]]);
  });
});

describe("captions that are not ready", () => {
  const ready = take("r1", [1, 2], [0, 1], [["deploy", 0, 0.5]]);
  const later = (rest: Partial<CaptionReplacement>) => take("r2", [3, 4], [0, 2], [["today,", 0, 0.5]], rest);
  const originals = words.map((word) => ({ ...word, source: "original" }));
  /** Refused with this status: the original words, untimed by anything that is ready, and never captions. */
  const refused = (replacements: CaptionReplacement[], status: string, options = {}) => {
    const sync = syncReplacementCaptions(words, replacements, { inserts: [{ at: 0, duration: 3 }], ...options });
    expect(sync).toMatchObject({ status, captionsReady: false, words: originals, originalWords: words });
    return sync.problems;
  };

  it("wait for a take that is still being transcribed", () => {
    expect(refused([ready, later({ status: "pending", takeWords: [] })], "pending")).toEqual([
      { kind: "pending", replacementId: "r2", message: "The replacement at 0:03 is still being transcribed. Captions wait for its words." },
    ]);
  });
  it("say which take failed, why if that is known, and to retry", () => {
    expect(refused([ready, later({ status: "failed" })], "failed")[0]).toEqual({
      kind: "failed", replacementId: "r2", message: "The replacement at 0:03 could not be transcribed. Captions need its words, so retry the transcription.",
    });
    expect(refused([later({ status: "failed", error: "The upload has not finished." })], "failed")[0]!.message)
      .toBe("The replacement at 0:03 could not be transcribed (The upload has not finished). Captions need its words, so retry the transcription.");
  });
  it("refuse words that arrive late, for a version of the edit that is no longer the current one", () => {
    expect(refused([ready, later({ revision: 1 })], "stale", { currentRevision: 2 })).toMatchObject([{ kind: "stale", replacementId: "r2" }]);
    expect(refused([later({ revision: 3 })], "stale", { currentRevision: 2 })).toHaveLength(1);
    // The same words for the current version are used, as are words when either side has no version.
    for (const [revision, currentRevision] of [[2, 2], [undefined, 2], [1, undefined], ["b", "b"]] as const) {
      expect(syncReplacementCaptions(words, [later({ revision })], { currentRevision }).status).toBe("ready");
    }
  });
  it("list everything in the way, and are pending while anything still is", () => {
    const mixed = [later({ revision: 1 }), take("r3", [5, 6], [0, 1], [], { status: "failed" }), take("r1", [1, 2], [0, 1], [], { status: "pending", revision: 1 })];
    expect(refused(mixed, "pending", { currentRevision: 2 }).map((p) => [p.kind, p.replacementId])).toEqual([["pending", "r1"], ["failed", "r3"], ["stale", "r2"]]);
    expect(refused(mixed.slice(0, 2), "failed", { currentRevision: 2 }).map((p) => p.kind)).toEqual(["failed", "stale"]);
  });
  it("refuse replacements that want the same audio", () => {
    const over = take("r2", [1.9, 3], [0, 1]);
    expect(refused([over, ready], "failed")).toEqual([
      { kind: "overlap", replacementId: "r2", message: "The replacements at 0:01 and 0:01 overlap, so captions cannot be timed. Revert one of them." },
    ]);
    // Inside a longer one, past others in between.
    expect(refused([take("a", [0, 5], [0, 1]), take("b", [1, 2], [0, 1]), take("c", [4, 6], [0, 1])], "failed").map((p) => [p.kind, p.replacementId]))
      .toEqual([["overlap", "b"], ["overlap", "c"]]);
  });
  it("refuse a replacement or a trim that is no stretch of audio", () => {
    const bad: [[number, number], [number, number]][] = [
      [[3, 2], [0, 1]], [[2, 2], [0, 1]], [[-1, 2], [0, 1]], [[NaN, 2], [0, 1]], [[1, Infinity], [0, 1]],
      [[1, 2], [1, 0.5]], [[1, 2], [-0.5, 1]], [[1, 2], [0, NaN]], [[1, 2], [0, Infinity]],
    ];
    for (const [original, trim] of bad) {
      expect(refused([ready, take("bad", original, trim)], "failed")).toMatchObject([{ kind: "invalid-interval", replacementId: "bad" }]);
    }
  });
});

describe("reverting", () => {
  it("has the original words to go back to, and leaves what it was given alone", () => {
    const input = [take("r1", [1.2, 3.3], [0.1, 1], [["deploy", 0, 0.9]], { revision: 4 })];
    const inserts = [{ at: 5, duration: 1 }, { at: 1, duration: 1 }];
    const before = structuredClone({ words, input, inserts });
    const sync = syncReplacementCaptions(words, input, { currentRevision: 4, inserts });
    expect({ words, input, inserts }).toEqual(before);
    expect(sync.originalWords).toEqual(words);
    // Changing the captions does not reach the words kept for reverting, nor the ones passed in.
    for (const word of sync.words) word.text = "changed";
    expect(sync.originalWords).toEqual(words);
    for (const word of sync.originalWords) word.text = "changed";
    expect(words).toEqual(before.words);
  });
  it("without replacements the captions are the original words", () => {
    expect(syncReplacementCaptions(words, [])).toEqual({
      status: "ready", captionsReady: true, words: words.map((word) => ({ ...word, source: "original" })), originalWords: words, problems: [],
    });
    expect(syncReplacementCaptions([], []).words).toEqual([]);
  });
});

describe("timing", () => {
  it("puts every word where its audio plays, for any mix of replacements and pauses", () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
    /** Stretches in order over `total` ticks, some of them touching. */
    const stretches = (total: number, longest: number) => {
      const found: Span[] = [];
      for (let start = random(5); start < total; start = found[found.length - 1]!.end + random(5)) found.push({ start, end: start + 1 + random(longest) });
      return found.filter(({ end }) => end <= total);
    };
    // A tick is 50 ms. The audio is rendered tick by tick, noting what each one plays, and the words are looked up in it.
    const seconds = ({ start, end }: Span) => ({ start: start / 20, end: end / 20 });
    const spoken = (spans: Span[], name: string) => spans.map((span, i) => ({ text: `${name}${i}`, ...span }));
    let checked = 0;
    for (let n = 0; n < 300; n++) {
      const original = spoken(stretches(120, 8), "word");
      const takes = stretches(120, 25).filter(() => random(3) > 0).map((span, i) => {
        const start = random(10);
        return { id: `take${i}`, original: span, trim: { start, end: start + random(30) }, words: spoken(stretches(40, 8), `take${i}.`) };
      });
      const pauses = original.filter(() => random(4) === 0).map(({ start }) => ({ at: start, duration: 1 + random(20) }));

      const plays: string[] = [];
      for (let tick = 0; tick < 120;) {
        for (let k = pauses.find(({ at }) => at === tick)?.duration ?? 0; k > 0; k--) plays.push("pause");
        const cut = takes.find((t) => t.original.start === tick);
        if (!cut) { plays.push(`original ${tick++}`); continue; }
        for (let k = cut.trim.start; k < cut.trim.end; k++) plays.push(`${cut.id} ${k}`);
        tick = cut.original.end;
      }
      /** From the first tick that plays any of the word to the last one before something else does. */
      const heard = (from: string, { start, end }: Span) => {
        const isWord = (what?: string) => what?.startsWith(`${from} `) && Number(what.split(" ")[1]) >= start && Number(what.split(" ")[1]) < end;
        const first = plays.findIndex(isWord);
        let last = first;
        while (isWord(plays[last + 1])) last++;
        return first < 0 ? undefined : seconds({ start: first, end: last + 1 });
      };

      const expected = [
        // A replacement in the middle of a word is a case of its own, above.
        ...original.filter((word) => !takes.some((t) => t.original.start > word.start && t.original.end < word.end))
          .map((word) => ({ text: word.text, ...heard("original", word) })),
        ...takes.flatMap((t) => t.words.map((word) => ({ text: word.text, ...heard(t.id, word) }))),
      ];
      const inSeconds = (spokenWords: typeof original) => spokenWords.map((word) => ({ text: word.text, ...seconds(word) }));
      const sync = syncReplacementCaptions(inSeconds(original), takes.map((t) => ({
        id: t.id, original: seconds(t.original), trim: seconds(t.trim), takeWords: inSeconds(t.words), status: "ready",
      })), { inserts: pauses.map(({ at, duration }) => ({ at: at / 20, duration: duration / 20 })) });
      const byText = new Map(sync.words.map(({ text, start, end }) => [text, { text, start, end }]));
      for (const word of expected) {
        expect(byText.get(word.text)).toEqual(word.start === undefined ? undefined : word);
        checked++;
      }
      sync.words.forEach((word, i) => { if (i) expect(word.start).toBeGreaterThanOrEqual(sync.words[i - 1]!.end); });
    }
    expect(checked).toBeGreaterThan(5000);
  });
});
