// The plan the export worker renders. What it sounds like, through ffmpeg, is tested in api/test/render.test.ts.
import { describe, expect, it } from "vitest";
import { editedDuration } from "../transcript/cuts";
import { fitRange, planReplacementRender, type PlannedReplacement, type RenderPlan, type RenderPlanInput } from "./renderPlan";

const base: RenderPlanInput = { durationSeconds: 10, sampleRate: 48_000, format: "wav", source: "raw" };
/** The take k1, 5 s long: 2.5 s of it, from 0.5 s, in place of the recording from 2 to 4 s. */
const retake: PlannedReplacement = { id: "r1", takeId: "k1", takeDurationSeconds: 5, original: { start: 2, end: 4 }, trim: { start: 0.5, end: 3 } };

function plan(input: Partial<RenderPlanInput> = {}): RenderPlan {
  const result = planReplacementRender({ ...base, ...input });
  if (!result.ok) throw new Error(`refused: ${result.reason}: ${result.message}`);
  return result;
}
const refusal = (input: Partial<RenderPlanInput>) => {
  const result = planReplacementRender({ ...base, ...input });
  return result.ok ? undefined : result;
};
/** The segments in short: what plays, from where in its own audio, and where in the output. */
const outline = ({ segments }: RenderPlan) =>
  segments.map((s) => [s.takeId ?? s.kind, s.sourceStartSeconds, s.sourceEndSeconds, s.outputStartSeconds, s.outputEndSeconds]);

describe("recordings without takes", () => {
  it("plan as the recording, whole and as it is", () => {
    const { identity, ...rest } = plan();
    expect(rest).toEqual({
      ok: true, format: "wav", source: "raw", outputDurationSeconds: 10, outputFrames: 480_000, durationToleranceSeconds: 1 / 48_000,
      segments: [{
        kind: "source", sourceStartSeconds: 0, sourceEndSeconds: 10, outputStartSeconds: 0, outputEndSeconds: 10,
        outputStartFrame: 0, outputEndFrame: 480_000, gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      }],
    });
    expect(plan({ cuts: [], inserts: [], replacements: [] }).identity).toBe(identity);
  });

  it("lose their cuts and gain their added pauses, for as long as the editor says", () => {
    const cuts = [{ start: 1, end: 2 }, { start: 6.25, end: 7 }];
    const inserts = [{ at: 5, duration: 0.5 }];
    const edited = plan({ cuts, inserts });
    expect(outline(edited)).toEqual([
      ["source", 0, 1, 0, 1], ["source", 2, 5, 1, 4], ["silence", 5, 5, 4, 4.5], ["source", 5, 6.25, 4.5, 5.75], ["source", 7, 10, 5.75, 8.75],
    ]);
    expect(edited.outputDurationSeconds).toBeCloseTo(editedDuration(cuts, 10, inserts));
  });

  it("drop a pause strictly inside a cut, and keep one at either edge", () => {
    const cuts = [{ start: 3, end: 4 }];
    expect(plan({ cuts, inserts: [{ at: 3.5, duration: 1 }] }).outputDurationSeconds).toBe(9);
    expect(outline(plan({ cuts, inserts: [{ at: 3, duration: 1 }, { at: 4, duration: 2 }] }))).toEqual([
      ["source", 0, 3, 0, 3], ["silence", 3, 3, 3, 4], ["silence", 4, 4, 4, 6], ["source", 4, 10, 6, 12],
    ]);
  });

  it("take cuts as the worker does: past the end, touching, overlapping, in any order, or of everything", () => {
    expect(outline(plan({ cuts: [{ start: 8, end: 99 }, { start: 2, end: 3 }, { start: 1, end: 2 }, { start: 2.5, end: 4 }, { start: 12, end: 13 }, { start: 6, end: 6 }] })))
      .toEqual([["source", 0, 1, 0, 1], ["source", 4, 8, 1, 5]]);
    expect(plan({ cuts: [{ start: 0, end: 10 }] })).toMatchObject({ segments: [], outputDurationSeconds: 0, outputFrames: 0 });
  });
});

describe("takes", () => {
  it("play their trimmed part in place of the original, and everything after moves", () => {
    const longer = plan({ replacements: [retake] });
    expect(outline(longer)).toEqual([["source", 0, 2, 0, 2], ["k1", 0.5, 3, 2, 4.5], ["source", 4, 10, 4.5, 10.5]]);
    expect(longer.segments[1]).toEqual({
      kind: "take", takeId: "k1", replacementId: "r1", sourceStartSeconds: 0.5, sourceEndSeconds: 3, outputStartSeconds: 2, outputEndSeconds: 4.5,
      outputStartFrame: 96_000, outputEndFrame: 216_000, gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
    });
    expect(longer.outputFrames).toBe(504_000);
    expect(outline(plan({ replacements: [{ ...retake, trim: { start: 1, end: 1.5 } }] }))[2]).toEqual(["source", 4, 10, 2.5, 8.5]);
  });

  it("can start and end the recording, meet each other or a cut, and come in any order", () => {
    const replacements = [
      { ...retake, id: "r3", takeId: "k3", original: { start: 9, end: 10 }, trim: { start: 0, end: 2 } },
      { ...retake, id: "r2", takeId: "k2", original: { start: 1, end: 3 }, trim: { start: 0, end: 1 } },
      { ...retake, original: { start: 0, end: 1 }, trim: { start: 4, end: 5 } },
    ];
    expect(outline(plan({ replacements, cuts: [{ start: 3, end: 4 }] }))).toEqual([
      ["k1", 4, 5, 0, 1], ["k2", 0, 1, 1, 2], ["source", 4, 9, 2, 7], ["k3", 0, 2, 7, 9],
    ]);
  });

  it("keep the added pauses around them and drop the ones inside what they replace", () => {
    const inserts = [{ at: 2, duration: 0.25 }, { at: 3, duration: 5 }, { at: 4, duration: 0.5 }];
    expect(outline(plan({ replacements: [retake], inserts }))).toEqual([
      ["source", 0, 2, 0, 2], ["silence", 2, 2, 2, 2.25], ["k1", 0.5, 3, 2.25, 4.75], ["silence", 4, 4, 4.75, 5.25], ["source", 4, 10, 5.25, 11.25],
    ]);
  });

  it("play at a linear gain, 1 when none is set", () => {
    const gain = (gainDb?: number) => plan({ replacements: [{ ...retake, gainDb }] }).segments[1]!.gain;
    expect(gain()).toBe(1);
    expect(gain(0)).toBe(1);
    expect(gain(6)).toBeCloseTo(1.9953, 4);
    expect(gain(-20)).toBeCloseTo(0.1);
    expect(plan({ replacements: [{ ...retake, gainDb: 6 }] }).segments.filter((s) => s.kind === "source").every((s) => s.gain === 1)).toBe(true);
  });

  it("fade for as long as asked, up to half of what plays", () => {
    const fades = (fadeInSeconds?: number, fadeOutSeconds?: number) => {
      const take = plan({ replacements: [{ ...retake, fadeInSeconds, fadeOutSeconds }] }).segments[1]!;
      return [take.fadeInSeconds, take.fadeOutSeconds];
    };
    expect(fades()).toEqual([0, 0]);
    expect(fades(0.1, 0.25)).toEqual([0.1, 0.25]);
    expect(fades(9, 1.3)).toEqual([1.25, 1.25]);
    expect(fades(-1, 0)).toEqual([0, 0]);
  });
});

describe("frames", () => {
  it("are the output's seconds rounded to a sample, with no gap or overlap between segments", () => {
    for (const sampleRate of [44_100, 48_000, 22_050, 11_025]) {
      const { segments, outputFrames, outputDurationSeconds } = plan({
        durationSeconds: 61.37 / 3, sampleRate, cuts: [{ start: 1 / 3, end: 0.7071 }, { start: 9.8765, end: 10.1234 }], inserts: [{ at: 7.0011, duration: 1 / 7 }],
        replacements: [{ ...retake, original: { start: 2.2222, end: 3.1415 }, trim: { start: 0.123, end: 4.5678 } }],
      });
      expect(segments).toHaveLength(7);
      let frame = 0;
      let second = 0;
      for (const s of segments) {
        expect([s.outputStartFrame, s.outputStartSeconds]).toEqual([frame, second]);
        expect(s.outputStartFrame).toBe(Math.round(s.outputStartSeconds * sampleRate));
        expect(s.outputEndFrame).toBe(Math.round(s.outputEndSeconds * sampleRate));
        expect(s.outputEndFrame).toBeGreaterThan(s.outputStartFrame);
        [frame, second] = [s.outputEndFrame, s.outputEndSeconds];
      }
      expect([outputFrames, outputDurationSeconds]).toEqual([frame, second]);
      expect(outputDurationSeconds).toBeCloseTo(61.37 / 3 - (0.7071 - 1 / 3) - 0.2469 + 1 / 7 - 0.9193 + 4.4448, 8);
    }
  });

  it("are the same for WAV and MP3; only how close the decoded file must come differs", () => {
    const wav = plan({ replacements: [retake], sampleRate: 44_100 });
    const mp3 = plan({ replacements: [retake], sampleRate: 44_100, format: "mp3" });
    expect(mp3.segments).toEqual(wav.segments);
    expect([mp3.outputDurationSeconds, mp3.outputFrames]).toEqual([wav.outputDurationSeconds, wav.outputFrames]);
    expect(wav.durationToleranceSeconds).toBe(1 / 44_100);
    expect(mp3.durationToleranceSeconds).toBe(0.05);
  });

  it("agree with playing random edits one millisecond at a time", () => {
    let seed = 20261228;
    const random = (below: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor((seed / 2 ** 32) * below); };
    let took = 0;
    for (let round = 0; round < 400; round++) {
      // Whole milliseconds, at 1000 samples a second. The recording is divided at random points; some parts are cut, some replaced.
      const length = 20 + random(60);
      const points = [...new Set([0, length, ...Array.from({ length: random(9) }, () => random(length))])].sort((a, b) => a - b);
      const cuts: [number, number][] = [];
      const takes: { id: string; from: number; to: number; trim: [number, number] }[] = [];
      for (let i = 0; i + 1 < points.length; i++) {
        const [from, to] = [points[i]!, points[i + 1]!];
        const what = random(3);
        const start = random(5);
        if (what === 1) cuts.push([from, to]);
        if (what === 2) takes.push({ id: `k${i}`, from, to, trim: [start, start + 1 + random(12)] });
      }
      const pauses = new Map(Array.from({ length: random(6) }, () => [random(4) ? points[random(points.length)]! : random(length + 1), 1 + random(6)] as const));

      const inCut = (t: number) => cuts.some(([from, to]) => t >= from && t < to);
      const expected: string[] = [];
      for (let t = 0; t <= length; t++) {
        const inside = (inCut(t - 1) && inCut(t)) || takes.some(({ from, to }) => t > from && t < to);
        if (!inside) for (let k = 0; k < (pauses.get(t) ?? 0); k++) expected.push("silence");
        const take = takes.find(({ from }) => from === t);
        if (take) for (let k = take.trim[0]; k < take.trim[1]; k++) expected.push(`${take.id}:${k}`);
        if (t < length && !inCut(t) && !takes.some(({ from, to }) => t >= from && t < to)) expected.push(`source:${t}`);
      }

      const s = (ms: number) => ms / 1000;
      const { segments, outputFrames } = plan({
        durationSeconds: s(length), sampleRate: 1000, cuts: cuts.map(([from, to]) => ({ start: s(from), end: s(to) })),
        inserts: [...pauses].map(([at, duration]) => ({ at: s(at), duration: s(duration) })),
        replacements: takes.map(({ id, from, to, trim }) => ({
          id, takeId: id, takeDurationSeconds: 1, original: { start: s(from), end: s(to) }, trim: { start: s(trim[0]), end: s(trim[1]) },
        })),
      });
      const played = segments.flatMap((segment) => Array.from({ length: segment.outputEndFrame - segment.outputStartFrame }, (_, k) =>
        segment.kind === "silence" ? "silence" : `${segment.takeId ?? "source"}:${Math.round(segment.sourceStartSeconds * 1000) + k}`));
      expect(played, `round ${round}`).toEqual(expected);
      expect(outputFrames).toBe(expected.length);
      took += takes.length;
    }
    expect(took).toBeGreaterThan(400);
  });
});

describe("identity", () => {
  const input: RenderPlanInput = {
    ...base, channels: 1, cuts: [{ start: 5, end: 6 }], inserts: [{ at: 7, duration: 0.5 }],
    replacements: [{ ...retake, gainDb: 2, fadeInSeconds: 0.1, fadeOutSeconds: 0.2 }, { ...retake, id: "r2", takeId: "k2", original: { start: 8, end: 9 } }],
  };
  const change = (part: Partial<PlannedReplacement>) => ({ replacements: [{ ...input.replacements![0]!, ...part }, input.replacements![1]!] });

  it("is the same for the same edits, however they are listed", () => {
    const { identity } = plan(input);
    expect(plan(structuredClone(input)).identity).toBe(identity);
    expect(plan({ ...input, replacements: [...input.replacements!].reverse() }).identity).toBe(identity);
    const spelledOut = { ...input.replacements![1]!, gainDb: 0, fadeInSeconds: 0, fadeOutSeconds: 0 };
    expect(plan({ ...input, replacements: [input.replacements![0]!, spelledOut] }).identity, "no gain is a gain of 0").toBe(identity);
  });

  it("is another for any change to what is rendered", () => {
    const changes: [string, Partial<RenderPlanInput>][] = [
      ["length", { durationSeconds: 10.001 }], ["rate", { sampleRate: 44_100 }], ["channels", { channels: 2 }],
      ["format", { format: "mp3" }], ["source", { source: "enhanced" }],
      ["no cut", { cuts: [] }], ["a cut's start", { cuts: [{ start: 5.001, end: 6 }] }], ["a cut's end", { cuts: [{ start: 5, end: 6.001 }] }],
      ["no pause", { inserts: [] }], ["a pause's place", { inserts: [{ at: 7.001, duration: 0.5 }] }], ["a pause's length", { inserts: [{ at: 7, duration: 0.501 }] }],
      ["fewer takes", { replacements: [input.replacements![0]!] }], ["the replacement", change({ id: "r9" })],
      ["the take", change({ takeId: "k9" })], ["the take's length", change({ takeDurationSeconds: 4 })],
      ["original start", change({ original: { start: 2.001, end: 4 } })], ["original end", change({ original: { start: 2, end: 4.001 } })],
      ["trim start", change({ trim: { start: 0.501, end: 3 } })], ["trim end", change({ trim: { start: 0.5, end: 3.001 } })],
      ["gain", change({ gainDb: 2.1 })], ["fade in", change({ fadeInSeconds: 0.11 })], ["fade out", change({ fadeOutSeconds: 0.21 })],
    ];
    const seen = new Map([[plan(input).identity, "unchanged"]]);
    for (const [name, changed] of changes) {
      const { identity } = plan({ ...input, ...changed });
      expect(seen.get(identity), name).toBeUndefined();
      seen.set(identity, name);
    }
    // Fades past half the take sound the same, but they are still a change to what was asked for.
    expect(plan({ ...input, ...change({ fadeInSeconds: 8 }) }).identity).not.toBe(plan({ ...input, ...change({ fadeInSeconds: 9 }) }).identity);
  });
});

describe("refusals", () => {
  it("name what is wrong, and never throw", () => {
    const cases: [string, string, Partial<RenderPlanInput>, RegExp][] = [
      ["no take selected", "failed-media", { replacements: [{ ...retake, takeId: undefined }] }, /take for 0:02\.0 to 0:04\.0 is missing/],
      ["no audio for the take", "failed-media", { replacements: [{ ...retake, takeDurationSeconds: undefined }] }, /missing or cannot be played/],
      ["an empty take", "failed-media", { replacements: [{ ...retake, takeDurationSeconds: 0 }] }, /missing or cannot be played/],
      ["no enhanced audio", "failed-media", { source: "enhanced", replacements: [{ ...retake, takeDurationSeconds: undefined }] }, /no enhanced audio.*export the original audio/],
      ["trimmed past its end", "failed-media", { replacements: [{ ...retake, trim: { start: 3, end: 5.5 } }] }, /not inside the take, which is 0:05\.0 long/],
      ["trimmed before its start", "failed-media", { replacements: [{ ...retake, trim: { start: -0.5, end: 1 } }] }, /not inside the take/],
      ["trimmed to nothing", "failed-media", { replacements: [{ ...retake, trim: { start: 1, end: 1 } }] }, /not inside the take/],
      ["two takes for the same audio", "overlap", { replacements: [retake, { ...retake, id: "r2", original: { start: 3.5, end: 5 } }] }, /parts at 0:02\.0 and 0:03\.5 overlap/],
      ["one inside another", "overlap", { replacements: [{ ...retake, id: "r2", original: { start: 2.5, end: 3 } }, retake] }, /overlap/],
      ["a cut into it", "overlap", { replacements: [retake], cuts: [{ start: 0, end: 1 }, { start: 3.9, end: 5 }] }, /cut overlaps the re-recorded part from 0:02\.0 to 0:04\.0/],
      ["a cut of all of it", "overlap", { replacements: [retake], cuts: [{ start: 1, end: 5 }] }, /cut overlaps/],
      ["a missing take, and further on two that collide", "overlap",
        { replacements: [{ ...retake, id: "r0", takeId: undefined, original: { start: 0, end: 1 } }, retake, { ...retake, id: "r2" }] }, /overlap/],
      ["past the end", "outside-recording", { replacements: [{ ...retake, original: { start: 9, end: 11 } }] }, /not inside the recording, which ends at 0:10\.0/],
      ["before the start", "outside-recording", { replacements: [{ ...retake, original: { start: -1, end: 1 } }] }, /not inside the recording/],
      ["replacing nothing", "invalid", { replacements: [{ ...retake, original: { start: 2, end: 2 } }] }, /does not replace anything/],
      ["no length", "invalid", { durationSeconds: 0 }, /no length/],
      ["a negative length", "invalid", { durationSeconds: -3 }, /no length/],
      ["an unknown length", "invalid", { durationSeconds: NaN }, /no length/],
      ["an endless length", "invalid", { durationSeconds: Infinity }, /no length/],
      ["no rate", "invalid", { sampleRate: 0 }, /no sample rate/],
      ["a negative rate", "invalid", { sampleRate: -44_100 }, /no sample rate/],
      ["a cut that is not a time", "invalid", { cuts: [{ start: NaN, end: 1 }] }, /not a number/],
      ["a pause that is not a time", "invalid", { inserts: [{ at: 1, duration: NaN }] }, /not a number/],
      ["a take that is not a time", "invalid", { replacements: [{ ...retake, trim: { start: 0, end: NaN } }] }, /not a number/],
      ["a gain past all sense", "invalid", { replacements: [{ ...retake, gainDb: 1e6 }] }, /not a number/],
    ];
    for (const [name, reason, input, message] of cases) {
      const result = refusal(input);
      expect(result, name).toMatchObject({ ok: false, reason });
      expect(result!.message, name).toMatch(message);
    }
    // What a damaged record might hold.
    for (const broken of [undefined, null, {}, { ...base, cuts: null, replacements: [null] }, { ...base, replacements: [{ id: "r1" }] }, { ...base, inserts: [undefined] }]) {
      expect(planReplacementRender(broken as never).ok).toBe(false);
    }
  });

  it("allow for times that were rounded to the millisecond", () => {
    // The take's trim was rounded up past its end and what it replaces past the recording's; the cut before it and the pause between them cross its start.
    const { segments, outputDurationSeconds } = plan({
      durationSeconds: 9.9996, cuts: [{ start: 7, end: 8.0004 }], inserts: [{ at: 8, duration: 1 }],
      replacements: [{ ...retake, takeDurationSeconds: 1.9997, original: { start: 8, end: 10 }, trim: { start: 0, end: 2 } }],
    });
    expect(segments.map((s) => s.kind)).toEqual(["source", "silence", "take"]);
    expect(segments[2]).toMatchObject({ sourceStartSeconds: 0, sourceEndSeconds: 1.9997 });
    expect(outputDurationSeconds).toBeCloseTo(7 + 1 + 1.9997);
  });

  it("leave the input as it was", () => {
    const freeze = <T>(value: T): T => { if (typeof value === "object" && value !== null) Object.values(Object.freeze(value)).forEach(freeze); return value; };
    const input = freeze({ ...base, cuts: [{ start: 6, end: 7 }, { start: 5, end: 6 }], inserts: [{ at: 9, duration: 1 }, { at: 1, duration: 1 }], replacements: [retake] });
    expect(planReplacementRender(input).ok).toBe(true);
  });
});

describe("fitRange", () => {
  it("brings back a range that runs a little past the end, and no other", () => {
    expect(fitRange({ start: 4, end: 10.03 }, 10)).toEqual({ start: 4, end: 10 }); // what an MP3's header can add
    expect(fitRange({ start: 4, end: 9.5 }, 10)).toEqual({ start: 4, end: 9.5 });
    expect(fitRange({ start: 4, end: 11 }, 10)).toEqual({ start: 4, end: 11 });
  });
});
