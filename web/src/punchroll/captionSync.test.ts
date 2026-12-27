import { describe, expect, it } from "vitest";
import { buildSrt } from "../../../api/src/captions";
import type { Insert, Word } from "../api/types";
import { toEditedTime } from "../transcript/cuts";
import { syncReplacementCaptions, type CaptionSync, type Replacement, type Span } from "./captionSync";

const w = (text: string, start: number, end: number, speaker?: string): Word => ({ text, start, end, ...(speaker ? { speaker } : {}) });
/** Word n starts at n seconds and lasts 0.8, so every gap is 0.2. */
const words = ["zero", "one", "two", "three", "four", "five", "six", "seven"].map((text, n) => w(text, n, n + 0.8));
const span = ([start, end]: [number, number]): Span => ({ start, end });
const replace = (original: [number, number], trim: [number, number], said: [string, number, number][], rest: Partial<Replacement> = {}): Replacement => ({
  id: "r1", original: span(original), trim: span(trim), takeWords: said.map(([text, start, end]) => ({ text, start, end })), status: "ready", ...rest,
});
const timed = (result: CaptionSync) => result.words.map(({ text, start, end }) => [text, start, end]);
const texts = (result: CaptionSync) => result.words.map((word) => word.text).join(" ");
const starts = (result: CaptionSync) => Object.fromEntries(result.words.map((word) => [word.text, word.start]));

describe("a replaced passage", () => {
  it("has the take's words where it was, and what follows moves by the difference in length", () => {
    const longer = syncReplacementCaptions(words, [replace([2, 4], [0, 3], [["TWO", 0.1, 1.1], ["THREE", 1.5, 2.6]])]);
    expect(longer).toMatchObject({ status: "ready", captionsReady: true, problems: [] });
    expect(timed(longer)).toEqual([
      ["zero", 0, 0.8], ["one", 1, 1.8], ["TWO", 2.1, 3.1], ["THREE", 3.5, 4.6], ["four", 5, 5.8], ["five", 6, 6.8], ["six", 7, 7.8], ["seven", 8, 8.8],
    ]);
    const shorter = syncReplacementCaptions(words, [replace([2, 4], [0, 0.7], [["both", 0.1, 0.6]])]);
    expect(timed(shorter).slice(1, 5)).toEqual([["one", 1, 1.8], ["both", 2.1, 2.6], ["four", 2.7, 3.5], ["five", 3.7, 4.5]]);
  });

  it("marks where each word comes from and keeps what else is known about the recording's own", () => {
    const spoken: Word[] = [{ ...w("Airtable", 0, 0.5, "spk_1"), confidence: 0.9, original: "air table" }, w("old", 1, 1.5, "spk_1")];
    expect(syncReplacementCaptions(spoken, [replace([1, 2], [0, 1], [["new", 0.25, 0.75]], { id: "take-7" })]).words).toEqual([
      { text: "Airtable", start: 0, end: 0.5, speaker: "spk_1", confidence: 0.9, original: "air table", source: "original" },
      { text: "new", start: 1.25, end: 1.75, source: "replacement", replacementId: "take-7" },
    ]);
  });

  it("does not take over the speaker labels of the take's own transcription", () => {
    const take = replace([1, 2], [0, 1], []);
    const [, word] = syncReplacementCaptions([w("a", 0, 1, "spk_1")], [{ ...take, takeWords: [w("new", 0, 1, "spk_0")] }]).words;
    expect(word).toEqual({ text: "new", start: 1, end: 2, source: "replacement", replacementId: "r1" });
  });

  it("only has the take's words inside the trim, clipped to it", () => {
    const said: [string, number, number][] = [["um", 0, 0.3], ["cut-in", 0.4, 0.9], ["kept", 1, 1.4], ["cut-off", 1.6, 2.2], ["sorry", 2.3, 2.7]];
    const result = syncReplacementCaptions(words, [replace([2, 4], [0.6, 2], said)]);
    expect(timed(result).slice(2, 6)).toEqual([["cut-in", 2, 2.3], ["kept", 2.4, 2.8], ["cut-off", 3, 3.4], ["four", 3.4, 4.2]]);
  });

  it("drops a take word the trim leaves only a rounding error of, not one that is short to begin with", () => {
    const said: [string, number, number][] = [["before", 0, 0.5003], ["blip", 0.7, 0.7], ["after", 1.4998, 2]];
    expect(texts(syncReplacementCaptions(words, [replace([1, 7], [0.5, 1.5], said)]))).toBe("zero blip seven");
  });

  it("keeps a word that runs into it or out of it, for the part that is still heard", () => {
    const result = syncReplacementCaptions(words, [replace([1.5, 3.3], [0, 1], [["take", 0.2, 0.9]])]);
    expect(timed(result).slice(1, 5)).toEqual([["one", 1, 1.5], ["take", 1.7, 2.4], ["three", 2.5, 3], ["four", 3.2, 4]]);
  });

  it("inside a single word leaves the word once, up to the passage", () => {
    const result = syncReplacementCaptions([w("loooong", 0, 4), w("next", 4.5, 5)], [replace([1, 2], [0, 2], [["take", 0, 2]])]);
    expect(timed(result)).toEqual([["loooong", 0, 1], ["take", 1, 3], ["next", 5.5, 6]]);
  });

  it("takes words whose edges are off by a rounding error, and only those", () => {
    const spoken = [w("before", 0, 1), w("a", 0.9997, 1.4), w("b", 1.5, 2.0004), w("after", 2, 2.5)];
    expect(texts(syncReplacementCaptions(spoken, [replace([1, 2], [0, 1], [["take", 0.1, 0.9]])]))).toBe("before take after");
    const outside = syncReplacementCaptions([w("a", 0.99, 1.4), w("b", 1.5, 2.01)], [replace([1, 2], [0, 1], [])]);
    expect(timed(outside)).toEqual([["a", 0.99, 1], ["b", 2, 2.01]]);
  });

  it("can be before the first word, after the last or in a recording with none", () => {
    const hello = (original: [number, number]) => [replace(original, [0, 2], [["hello", 0.5, 1]])];
    expect(timed(syncReplacementCaptions([w("a", 1, 2)], hello([0, 1])))).toEqual([["hello", 0.5, 1], ["a", 2, 3]]);
    expect(timed(syncReplacementCaptions([w("a", 1, 2)], hello([3, 4])))).toEqual([["a", 1, 2], ["hello", 3.5, 4]]);
    expect(timed(syncReplacementCaptions([], hello([3, 4])))).toEqual([["hello", 3.5, 4]]);
  });
});

describe("several replacements", () => {
  const first = replace([1, 2], [0.5, 3], [["ONE", 0.75, 2.75]], { id: "first" }); // 1.5 s longer
  const second = replace([4, 6], [0, 0.5], [["FOUR-FIVE", 0.1, 0.4]], { id: "second" }); // 1.5 s shorter
  const third = replace([6, 7], [0, 1.25], [["SIX", 0, 1.25]], { id: "third" }); // 0.25 s longer

  it("of different lengths add up", () => {
    const result = syncReplacementCaptions(words, [first, second]);
    expect(timed(result)).toEqual([
      ["zero", 0, 0.8], ["ONE", 1.25, 3.25], ["two", 3.5, 4.3], ["three", 4.5, 5.3], ["FOUR-FIVE", 5.6, 5.9], ["six", 6, 6.8], ["seven", 7, 7.8],
    ]);
    expect(result.words.map((word) => word.replacementId)).toEqual([undefined, "first", undefined, undefined, "second", undefined, undefined]);
  });

  it("come out the same in whatever order they are given", () => {
    const inOrder = syncReplacementCaptions(words, [first, second, third]);
    expect(syncReplacementCaptions(words, [third, first, second]).words).toEqual(inOrder.words);
    expect(starts(inOrder)).toMatchObject({ "FOUR-FIVE": 5.6, SIX: 6, seven: 7.25 });
  });

  it("can touch, and a word across the two is gone with them", () => {
    const spoken = [w("a", 0, 1), w("across", 1.5, 2.5), w("b", 3, 3.5)];
    const result = syncReplacementCaptions(spoken, [replace([1, 2], [0, 2], [["left", 0, 2]]), replace([2, 3], [0, 0.5], [["right", 0, 0.5]], { id: "r2" })]);
    expect(timed(result)).toEqual([["a", 0, 1], ["left", 1, 3], ["right", 3, 3.5], ["b", 3.5, 4]]);
  });
});

describe("an empty take", () => {
  it("removes the passage and closes the gap", () => {
    expect(timed(syncReplacementCaptions(words, [replace([2, 5], [0, 0], [])]))).toEqual([
      ["zero", 0, 0.8], ["one", 1, 1.8], ["five", 2, 2.8], ["six", 3, 3.8], ["seven", 4, 4.8],
    ]);
    expect(timed(syncReplacementCaptions(words, [replace([0, 7], [1.2, 1.2], [["trimmed", 1, 1.5]])]))).toEqual([["seven", 0, 0.8]]);
  });

  it("in which nothing was said, but that has a length, still takes its time", () => {
    expect(timed(syncReplacementCaptions(words, [replace([2, 5], [0, 1], [])])).slice(1, 3)).toEqual([["one", 1, 1.8], ["five", 3, 3.8]]);
  });

  it("times what is left as the editor times a cut", () => {
    const cuts = [{ start: 1, end: 2 }, { start: 3.4, end: 5.2 }];
    const inserts = [{ at: 1, duration: 0.5 }, { at: 4, duration: 2 }, { at: 6, duration: 0.25 }];
    const result = syncReplacementCaptions(words, cuts.map((cut, n) => replace([cut.start, cut.end], [0, 0], [], { id: `cut-${n}` })), { inserts });
    expect(texts(result)).toBe("zero two three five six seven");
    for (const { text, start } of result.words) expect(start).toBeCloseTo(toEditedTime(cuts, words.find((word) => word.text === text)!.start, inserts), 6);
  });
});

describe("pauses", () => {
  const take = replace([2, 4], [0, 3], [["take", 0.5, 2.5]]);
  const withPause = (...inserts: Insert[]) => syncReplacementCaptions(words, [take], { inserts });

  it("between words, in the recording and in the take, stay as long as they are", () => {
    const spoken = [w("a", 0, 0.5), w("b", 3, 3.5), w("c", 6.5, 7), w("d", 10, 10.5)];
    const result = syncReplacementCaptions(spoken, [replace([3, 6.5], [1, 6], [["x", 1, 2], ["y", 4.5, 5]])]);
    expect(timed(result)).toEqual([["a", 0, 0.5], ["x", 3, 4], ["y", 6.5, 7], ["c", 8, 8.5], ["d", 11.5, 12]]);
  });

  it("that were added move the words from their point on, and add up with the takes", () => {
    expect(starts(withPause({ at: 1, duration: 0.5 }))).toMatchObject({ zero: 0, one: 1.5, take: 3, four: 5.5 });
    expect(starts(withPause({ at: 6, duration: 2 }))).toMatchObject({ take: 2.5, five: 6, six: 9, seven: 10 });
    expect(starts(withPause({ at: 6, duration: 2 }, { at: 1, duration: 0.5 }))).toMatchObject({ zero: 0, one: 1.5, take: 3, five: 6.5, six: 9.5 });
  });

  it("do not stretch the word that ends where they start", () => {
    const spoken = [w("a", 0, 1), w("b", 1, 2)];
    expect(timed(syncReplacementCaptions(spoken, [], { inserts: [{ at: 1, duration: 3 }] }))).toEqual([["a", 0, 1], ["b", 4, 5]]);
  });

  it("at a passage's edge play there: before the take, or after it", () => {
    expect(starts(withPause({ at: 2, duration: 1 }))).toMatchObject({ one: 1, take: 3.5, four: 6 });
    expect(starts(withPause({ at: 4, duration: 1 }))).toMatchObject({ one: 1, take: 2.5, four: 6 });
  });

  it("strictly inside a passage are gone with it", () => {
    expect(withPause({ at: 3, duration: 1 }).words).toEqual(withPause().words);
  });
});

describe("captions that are not ready", () => {
  const ready = replace([1, 2], [0, 3], [["ONE", 0, 3]], { id: "ready" });
  const waiting = replace([4, 5], [0, 0], [], { id: "waiting", status: "pending" });
  const broken = replace([6, 7], [0, 0], [], { id: "broken", status: "failed" });
  const refused = (replacements: Replacement[], options?: Parameters<typeof syncReplacementCaptions>[2]) => {
    const result = syncReplacementCaptions(words, replacements, options);
    expect(result.captionsReady).toBe(false);
    expect(result.words).toEqual(words); // all of them, as they were: none of a take's, none moved, none marked
    expect(result.originalWords).toEqual(words);
    return result;
  };
  const kinds = (result: CaptionSync) => result.problems.map((p) => [p.kind, p.replacementId]);

  it("wait for every take", () => {
    const result = refused([ready, waiting], { inserts: [{ at: 1, duration: 1 }] });
    expect(result.status).toBe("pending");
    expect(kinds(result)).toEqual([["pending", "waiting"]]);
    expect(result.problems[0]!.message).toBe("Transcribing the take at 0:04. The captions keep the original words until it is done.");
  });

  it("ask for a retry when a take could not be transcribed", () => {
    const result = refused([ready, broken]);
    expect(result.status).toBe("failed");
    expect(kinds(result)).toEqual([["failed", "broken"]]);
    expect(result.problems[0]!.message).toMatch(/0:06 .*retry/);
  });

  it("list a take to retry while another is still being transcribed", () => {
    const result = refused([broken, waiting, ready]);
    expect(result.status).toBe("pending");
    expect(kinds(result)).toEqual([["pending", "waiting"], ["failed", "broken"]]);
  });

  it("never have the words of a response that comes too late", () => {
    const again = { ...ready, takeWords: [{ text: "again", start: 0.5, end: 1 }], revision: 2 };
    expect(texts(syncReplacementCaptions(words, [again], { currentRevision: 2 }))).toBe("zero again two three four five six seven");
    // The first take's words come in now, after the passage was recorded again: in its place, or next to it.
    for (const replacements of [[{ ...ready, revision: 1 }], [again, { ...ready, revision: 1, id: "late" }]]) {
      const result = refused(replacements, { currentRevision: 2 });
      expect(result.status).toBe("stale");
      expect(kinds(result)).toEqual([["stale", replacements.at(-1)!.id]]);
    }
  });

  it("are only stale when both revisions are known", () => {
    expect(syncReplacementCaptions(words, [{ ...ready, revision: 1 }]).status).toBe("ready");
    expect(syncReplacementCaptions(words, [ready], { currentRevision: 2 }).status).toBe("ready");
    expect(syncReplacementCaptions(words, [{ ...ready, revision: 0 }], { currentRevision: 0 }).status).toBe("ready");
    expect(refused([{ ...ready, revision: 0 }], { currentRevision: 1 }).status).toBe("stale");
    // Any other revision, not only an earlier one.
    expect(refused([{ ...ready, revision: 3 }], { currentRevision: 2 }).status).toBe("stale");
  });

  it("need replacements that do not overlap", () => {
    const wide = replace([1, 6], [0, 1], [], { id: "wide" });
    const inside = replace([2, 3], [0, 1], [], { id: "inside" });
    const late = replace([5.5, 7], [0, 1], [], { id: "late" });
    const result = refused([late, wide, inside]);
    expect(result.status).toBe("failed");
    expect(kinds(result)).toEqual([["overlap", "inside"], ["overlap", "late"]]);
    expect(result.problems[0]!.message).toBe("The replacement at 0:02 overlaps the one at 0:01. Change or remove one of them.");
    // Before a retry, which would not settle it.
    expect(refused([broken, { ...broken, id: "same", status: "ready" }]).problems.map((p) => p.kind)).toEqual(["overlap", "failed"]);
  });

  it("allow passages that touch, give or take a rounding error", () => {
    expect(syncReplacementCaptions(words, [replace([1, 2.0004], [0, 1], []), replace([2, 3], [0, 1], [], { id: "r2" })]).status).toBe("ready");
    expect(syncReplacementCaptions(words, [replace([0.1, 0.1 + 0.2], [0, 1], []), replace([0.3, 3], [0, 1], [], { id: "r2" })]).status).toBe("ready");
  });

  it.each<[string, Partial<Replacement>]>([
    ["a passage that ends before it starts", { original: { start: 3, end: 2 } }],
    ["a passage with nothing in it", { original: { start: 2, end: 2 } }],
    ["a passage before the recording", { original: { start: -1, end: 2 } }],
    ["a passage without a start", { original: { start: NaN, end: 2 } }],
    ["a passage without an end", { original: { start: 2, end: Infinity } }],
    ["a trim that ends before it starts", { trim: { start: 2, end: 1 } }],
    ["a trim before the take", { trim: { start: -1, end: 1 } }],
    ["a trim without an end", { trim: { start: 0, end: NaN } }],
    ["a take word without a time", { takeWords: [{ text: "x", start: NaN, end: 1 }] }],
    ["a take word that ends before it starts", { takeWords: [{ text: "x", start: 1, end: 0.5 }] }],
  ])("need usable times: not %s", (_, wrong) => {
    const result = refused([replace([4, 5], [0, 1], [], { id: "fine" }), { ...ready, ...wrong }]);
    expect(result.status).toBe("failed");
    expect(kinds(result)).toEqual([["invalid-interval", "ready"]]);
  });
});

describe("the original words", () => {
  const freeze = <T,>(value: T): T => { if (value && typeof value === "object") Object.values(Object.freeze(value)).forEach(freeze); return value; };

  it("come back when the replacement is taken out, and nothing passed in is changed", () => {
    const spoken = freeze(words.map((word) => ({ ...word, speaker: "spk_0" })));
    const replacements = freeze([replace([4, 6], [0, 1], [["b", 0, 1]]), replace([1, 2], [0, 3], [["a", 0, 3]], { id: "r2" })]);
    const inserts = freeze([{ at: 7, duration: 1 }, { at: 3, duration: 1 }]);
    const replaced = syncReplacementCaptions(spoken, replacements, { inserts });
    expect(texts(replaced)).toBe("zero a two three b six seven");
    expect(replaced.originalWords).toEqual(spoken);
    expect(syncReplacementCaptions(replaced.originalWords, []).words).toEqual(spoken.map((word) => ({ ...word, source: "original" })));
  });

  it("are a copy of their own: changing a caption, or the words passed in, does not change what a revert goes back to", () => {
    for (const status of ["ready", "failed"] as const) {
      const spoken = [w("zero", 0, 0.8), w("one", 1, 1.8)];
      const result = syncReplacementCaptions(spoken, [replace([1, 2], [0, 1], [], { status })]);
      result.words[0]!.text = "changed";
      expect(spoken[0]!.text).toBe("zero");
      spoken[0]!.text = "changed too";
      expect(result.originalWords).toEqual([w("zero", 0, 0.8), w("one", 1, 1.8)]);
    }
  });
});

describe("against the audio", () => {
  // Lays the output out frame by frame (10 ms), as a renderer would, and reads off where each word is heard.
  // It shares no code with syncReplacementCaptions.
  it("every word is captioned from where it is first heard to where the audio moves on, for random edits", () => {
    let seed = 7;
    const random = (n: number) => { seed = (seed * 16807) % 2147483647; return seed % n; };
    /** Random spans one after the other, on whole frames. */
    const spans = (until: number, gap: number, length: number) => {
      const out: Span[] = [];
      for (let start = random(gap); start < until; start = out[out.length - 1]!.end + random(gap)) out.push({ start, end: start + 1 + random(length) });
      return out;
    };
    const seconds = ({ start, end }: Span) => ({ start: start / 100, end: end / 100 });
    const transcript = (audio: string, said: Span[]) => said.map((s, n) => ({ text: `${audio} word ${n}`, ...seconds(s) }));

    for (let run = 0; run < 500; run++) {
      const length = 600;
      const spoken = spans(length, 30, 60);
      const passages = spans(length, 250, 120).map((original, n) => {
        const start = random(40);
        const trim = { start, end: start + (random(4) ? random(150) : 0) };
        return { id: `take ${n}`, original, trim, said: spans(200, 30, 60) };
      });
      // Added pauses: before a word, as the editor adds them, or at a passage's edge.
      const places = [...spoken.map((s) => s.start), ...passages.flatMap((p) => [p.original.start, p.original.end])];
      const pauses = new Map(Array.from({ length: random(5) }, () => [places[random(places.length)]!, 1 + random(80)] as const));

      const wordAt = new Map<string, string>(); // a frame of the recording or of a take -> the word said in it
      for (const [audio, said] of [["recording", spoken] as const, ...passages.map((p) => [p.id, p.said] as const)]) {
        said.forEach((s, n) => { for (let f = s.start; f < s.end; f++) wordAt.set(`${audio} ${f}`, `${audio} word ${n}`); });
      }

      const output: string[] = [];
      const joins = new Set<number>(); // where the output goes over to a take, which may be empty
      for (let f = 0; f <= length + 200; f++) {
        if (!passages.some(({ original }) => f > original.start && f < original.end)) for (let k = 0; k < (pauses.get(f) ?? 0); k++) output.push("silence");
        const passage = passages.find(({ original }) => original.start === f);
        if (passage) {
          joins.add(output.length);
          for (let k = passage.trim.start; k < passage.trim.end; k++) output.push(`${passage.id} ${k}`);
        }
        if (!passages.some(({ original }) => f >= original.start && f < original.end)) output.push(`recording ${f}`);
      }

      const heard = new Map<string, Span>();
      output.forEach((frame, n) => {
        const word = wordAt.get(frame);
        const before = word === undefined ? undefined : heard.get(word);
        if (word !== undefined && !before) heard.set(word, { start: n, end: n + 1 });
        else if (before?.end === n && !joins.has(n)) before.end = n + 1;
      });

      const result = syncReplacementCaptions(transcript("recording", spoken), passages.map(({ id, original, trim, said }) => ({
        id, original: seconds(original), trim: seconds(trim), takeWords: transcript(id, said), status: "ready",
      })), { inserts: [...pauses].map(([frame, frames]) => ({ at: frame / 100, duration: frames / 100 })) });
      expect(result.status).toBe("ready");
      expect(timed(result)).toEqual([...heard].map(([text, s]) => [text, s.start / 100, s.end / 100]));
    }
  });
});

describe("the export's caption writer", () => {
  it("takes the words as they are: they are timed to the output, so there are no cuts or pauses left to apply", () => {
    const spoken = [w("Welcome", 0.5, 0.9), w("back.", 1, 1.4), w("The", 2, 2.2), w("trek", 2.3, 2.6), w("works.", 2.7, 3.2), w("Goodbye.", 4, 4.6), w("Everyone.", 5, 5.8)];
    const { words: captions, captionsReady } = syncReplacementCaptions(spoken, [
      replace([2, 3.4], [0.3, 2.3], [["Um,", 0, 0.2], ["the", 0.4, 0.6], ["trick", 0.7, 0.9], ["works.", 1, 1.5], ["Really.", 1.7, 2.2]]),
      replace([5, 6], [0, 0.8], [["All.", 0, 0.8]], { id: "r2" }),
    ], { inserts: [{ at: 4, duration: 1 }] });
    expect(captionsReady).toBe(true);
    expect(buildSrt(captions.map((word) => ({ confidence: 1, ...word })), [])).toBe([
      "1", "00:00:00,500 --> 00:00:01,400", "Welcome back.", "",
      "2", "00:00:02,100 --> 00:00:03,200", "the trick works.", "",
      "3", "00:00:03,400 --> 00:00:04,100", "Really.", "",
      "4", "00:00:05,600 --> 00:00:06,300", "Goodbye.", "",
      "5", "00:00:06,600 --> 00:00:07,400", "All.", "",
    ].join("\n"));
  });
});
