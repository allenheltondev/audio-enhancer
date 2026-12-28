// The plan of an export with re-recorded passages. The export worker renders the same plan with ffmpeg; that is
// tested in api/test/replacements.test.ts.
import { describe, expect, it } from "vitest";
import { endingWithin, planReplacementRender, type RenderPlan, type RenderPlanInput, type Replacement } from "./renderPlan";

const RATE = 48000;
const base: RenderPlanInput = { durationSeconds: 10, sampleRate: RATE, format: "wav", source: "enhanced" };
const passage = (original: [number, number], trim: [number, number], more: Partial<Replacement> = {}): Replacement => ({
  id: "r1", takeId: "t1", takeDurationSeconds: 5, original: { start: original[0], end: original[1] }, trim: { start: trim[0], end: trim[1] }, ...more,
});
function planned(input: Partial<RenderPlanInput> = {}): RenderPlan {
  const plan = planReplacementRender({ ...base, ...input });
  if (!plan.ok) throw new Error(`${plan.reason}: ${plan.message}`);
  return plan;
}
const refusal = (input: Partial<RenderPlanInput>) => {
  const plan = planReplacementRender({ ...base, ...input });
  return plan.ok ? "planned" : plan.reason;
};
/** "take 1-4 @2-5": what plays, and when. */
const shape = (plan: RenderPlan) => plan.segments.map((s) => `${s.kind} ${s.sourceStartSeconds}-${s.sourceEndSeconds} @${s.outputStartSeconds}-${s.outputEndSeconds}`);

/** Deterministic random numbers in [0, 1). */
function random(seed: number) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
}

describe("a project with nothing re-recorded", () => {
  it("plays the recording as it is", () => {
    expect(planned()).toEqual({
      ok: true, format: "wav", source: "enhanced", outputDurationSeconds: 10, outputFrames: 480000, durationToleranceSeconds: 1 / RATE, identity: expect.any(String),
      segments: [{ kind: "source", sourceStartSeconds: 0, sourceEndSeconds: 10, outputStartSeconds: 0, outputEndSeconds: 10, outputStartFrame: 0, outputEndFrame: 480000,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0 }],
    });
    expect(shape(planned({ cuts: undefined, inserts: undefined, replacements: [] }))).toEqual(["source 0-10 @0-10"]);
  });

  it("leaves out the cuts, however they are listed, and adds the pauses", () => {
    expect(shape(planned({ cuts: [{ start: 1, end: 2 }, { start: 4, end: 5.5 }], inserts: [{ at: 3, duration: 0.5 }] }))).toEqual([
      "source 0-1 @0-1", "source 2-3 @1-2", "silence 3-3 @2-2.5", "source 3-4 @2.5-3.5", "source 5.5-10 @3.5-8",
    ]);
    // Out of order, overlapping, touching, empty, before the start and past the end.
    const messy = [{ start: 8, end: 15 }, { start: 3, end: 5 }, { start: 2, end: 4 }, { start: 5, end: 6 }, { start: 7, end: 7 }, { start: -3, end: 1 }];
    expect(shape(planned({ cuts: messy }))).toEqual(["source 1-2 @0-1", "source 6-8 @1-3"]);
    expect(planned({ cuts: [{ start: 0, end: 10 }] })).toMatchObject({ segments: [], outputFrames: 0, outputDurationSeconds: 0 });
  });

  it("drops a pause strictly inside a cut, and keeps one at its edge or past the end", () => {
    const cuts = [{ start: 2, end: 4 }];
    expect(planned({ cuts, inserts: [{ at: 3, duration: 1 }] }).outputDurationSeconds).toBe(8);
    for (const at of [2, 4]) expect(shape(planned({ cuts, inserts: [{ at, duration: 1 }] }))).toEqual(["source 0-2 @0-2", `silence ${at}-${at} @2-3`, "source 4-10 @3-9"]);
    expect(shape(planned({ inserts: [{ at: 0, duration: 1 }, { at: 12, duration: 2 }] }))).toEqual(["silence 0-0 @0-1", "source 0-10 @1-11", "silence 10-10 @11-13"]);
  });
});

describe("a re-recorded passage", () => {
  it("plays the trimmed take in its place and moves what follows, for a longer and a shorter take", () => {
    const longer = planned({ replacements: [passage([2, 4], [1, 4.5])] });
    expect(shape(longer)).toEqual(["source 0-2 @0-2", "take 1-4.5 @2-5.5", "source 4-10 @5.5-11.5"]);
    expect(longer.segments[1]).toEqual({
      kind: "take", takeId: "t1", replacementId: "r1", sourceStartSeconds: 1, sourceEndSeconds: 4.5, outputStartSeconds: 2, outputEndSeconds: 5.5,
      outputStartFrame: 96000, outputEndFrame: 264000, gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
    });
    expect(longer.outputFrames).toBe(552000);
    expect(shape(planned({ replacements: [passage([2, 4], [0, 0.5])] }))).toEqual(["source 0-2 @0-2", "take 0-0.5 @2-2.5", "source 4-10 @2.5-8.5"]);
  });

  it("can be the start, the end or all of the recording, or touch another passage or a cut", () => {
    expect(shape(planned({ replacements: [passage([0, 1], [0, 2])] }))).toEqual(["take 0-2 @0-2", "source 1-10 @2-11"]);
    expect(shape(planned({ replacements: [passage([9, 10], [0, 2])] }))).toEqual(["source 0-9 @0-9", "take 0-2 @9-11"]);
    expect(shape(planned({ replacements: [passage([0, 10], [0, 2])] }))).toEqual(["take 0-2 @0-2"]);
    const touching = planned({
      cuts: [{ start: 1, end: 2 }, { start: 5, end: 6 }],
      replacements: [passage([4, 5], [0, 1], { id: "b", takeId: "t2" }), passage([2, 4], [3, 3.5], { id: "a" })], // listed out of order
    });
    expect(shape(touching)).toEqual(["source 0-1 @0-1", "take 3-3.5 @1-1.5", "take 0-1 @1.5-2.5", "source 6-10 @2.5-6.5"]);
    expect(touching.segments.map((s) => [s.takeId, s.replacementId])).toEqual([[undefined, undefined], ["t1", "a"], ["t2", "b"], [undefined, undefined]]);
  });

  it("takes added pauses at its edges, before it or after it, and drops one inside", () => {
    const replacements = [passage([2, 4], [0, 1]), passage([4, 5], [1, 2], { id: "r2" })];
    expect(shape(planned({ replacements, inserts: [{ at: 2, duration: 0.5 }, { at: 3, duration: 9 }, { at: 4, duration: 0.25 }, { at: 5, duration: 0.5 }] }))).toEqual([
      "source 0-2 @0-2", "silence 2-2 @2-2.5", "take 0-1 @2.5-3.5", "silence 4-4 @3.5-3.75", "take 1-2 @3.75-4.75", "silence 5-5 @4.75-5.25", "source 5-10 @5.25-10.25",
    ]);
  });

  it("has a linear gain, and fades of at most half of what plays", () => {
    const take = (more: Partial<Replacement>) => planned({ replacements: [passage([2, 4], [1, 2], more)] }).segments[1]!;
    expect(take({ gainDb: 6 }).gain).toBeCloseTo(1.9953, 4);
    expect(take({ gainDb: -20 }).gain).toBeCloseTo(0.1, 10);
    expect(take({ gainDb: 0 }).gain).toBe(1);
    expect(take({ fadeInSeconds: 0.02, fadeOutSeconds: 0.3 })).toMatchObject({ fadeInSeconds: 0.02, fadeOutSeconds: 0.3 });
    expect(take({ fadeInSeconds: 3, fadeOutSeconds: 0.7 })).toMatchObject({ fadeInSeconds: 0.5, fadeOutSeconds: 0.5 });
    expect(take({ fadeInSeconds: -1 }).fadeInSeconds).toBe(0);
  });

  it("allows for times rounded to the millisecond", () => {
    // The take is 4.9996 s long and the recording 9.9996 s; both were saved as 5 and 10.
    const plan = planned({ durationSeconds: 9.9996, replacements: [passage([8, 10], [0, 5], { takeDurationSeconds: 4.9996 })] });
    expect(shape(plan)).toEqual(["source 0-8 @0-8", "take 0-4.9996 @8-12.9996"]);
    // A cut and a passage that meet at a time each of them rounded differently.
    expect(refusal({ cuts: [{ start: 1, end: 2.0004 }], replacements: [passage([2, 4], [0, 1])] })).toBe("planned");
    expect(refusal({ cuts: [{ start: 1, end: 2.002 }], replacements: [passage([2, 4], [0, 1])] })).toBe("overlap");
  });
});

describe("a passage or trim that runs over the end of its audio", () => {
  it("ends there when a codec explains it, and is left to be refused when it does not", () => {
    expect(endingWithin({ start: 1, end: 5.08 }, 5)).toEqual({ start: 1, end: 5 });
    for (const interval of [{ start: 1, end: 5 }, { start: 1, end: 4 }, { start: 1, end: 5.2 }, { start: 5, end: 5.05 }, { start: 6, end: 7 }]) expect(endingWithin(interval, 5)).toBe(interval);
  });
});

describe("the frames of a plan", () => {
  /** Random edits that do not overlap (they may touch), with times on a grid of `step` seconds. */
  function edits(seed: number, step: number, seconds: number) {
    const next = random(seed);
    const at = (n: number) => Math.round(n * step * 1e6) / 1e6;
    const last = Math.floor(seconds / step + 1e-6);
    const cuts: { start: number; end: number }[] = [];
    const inserts: { at: number; duration: number }[] = [];
    const replacements: Replacement[] = [];
    for (let n = 0; n < last;) {
      const end = Math.min(last, n + 1 + Math.floor((next() * 0.9) / step));
      const kind = next();
      if (kind < 0.3) cuts.push({ start: at(n), end: at(end) });
      else if (kind < 0.6) {
        const from = Math.floor(next() * 100);
        replacements.push(passage([at(n), at(end)], [at(from), at(from + 1 + Math.floor(next() / step))], { id: `r${n}`, takeId: `t${n}`, takeDurationSeconds: 99 }));
      }
      if (next() < 0.4) inserts.push({ at: at(n + Math.floor(next() * (end - n + 1))), duration: at(1 + Math.floor((next() * 0.5) / step)) });
      n = end;
    }
    return { cuts, inserts: inserts.sort((a, b) => a.at - b.at), replacements };
  }

  it("match a model that lays the output out one millisecond at a time", () => {
    const seconds = 6;
    let takes = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const { cuts, inserts, replacements } = edits(seed, 0.001, seconds);
      const plan = planned({ durationSeconds: seconds, sampleRate: 1000, cuts, inserts, replacements });
      takes += replacements.length;
      const ms = (time: number) => Math.round(time * 1000);
      const gone = [...cuts, ...replacements.map((r) => r.original)];
      const model: string[] = [];
      for (let t = 0; t <= seconds * 1000; t++) {
        for (const insert of inserts) {
          if (ms(insert.at) === t && !gone.some((g) => ms(g.start) < t && t < ms(g.end))) model.push(...Array<string>(ms(insert.duration)).fill("-"));
        }
        for (const r of replacements) if (ms(r.original.start) === t) for (let k = ms(r.trim.start); k < ms(r.trim.end); k++) model.push(`${r.takeId}:${k}`);
        if (t < seconds * 1000 && !gone.some((g) => ms(g.start) <= t && t < ms(g.end))) model.push(`${t}`);
      }
      const output = plan.segments.flatMap((s) => Array.from({ length: s.outputEndFrame - s.outputStartFrame },
        (_, k) => (s.kind === "silence" ? "-" : s.kind === "take" ? `${s.takeId}:${ms(s.sourceStartSeconds) + k}` : `${ms(s.sourceStartSeconds) + k}`)));
      expect(output, `seed ${seed}`).toEqual(model);
      expect(plan.outputFrames).toBe(model.length);
    }
    expect(takes).toBeGreaterThan(200);
  });

  it("are the rounded times, without gaps or overlaps, whatever the times and the rate", () => {
    for (const sampleRate of [8000, 22050, 44100, 48000, 96000]) {
      for (let seed = 1; seed <= 40; seed++) {
        const seconds = 20;
        const { cuts, inserts, replacements } = edits(seed, 0.0137, seconds);
        const plan = planned({ durationSeconds: seconds, sampleRate, cuts, inserts, replacements });
        let frame = 0;
        let exact = 0;
        for (const s of plan.segments) {
          expect(s.outputStartFrame).toBe(frame);
          expect(s.outputStartFrame).toBe(Math.round(s.outputStartSeconds * sampleRate));
          expect(s.outputEndFrame).toBe(Math.round(s.outputEndSeconds * sampleRate));
          expect(Math.abs(s.outputStartFrame - exact * sampleRate)).toBeLessThanOrEqual(0.5001); // rounding never adds up
          exact += s.kind === "silence" ? s.outputEndSeconds - s.outputStartSeconds : s.sourceEndSeconds - s.sourceStartSeconds;
          frame = s.outputEndFrame;
        }
        expect(plan.outputFrames).toBe(frame);
        expect(plan.outputFrames).toBe(Math.round(plan.outputDurationSeconds * sampleRate));
      }
    }
  });
});

describe("the format", () => {
  it("changes how exact the decoded length is, not the plan", () => {
    const edits = { cuts: [{ start: 1, end: 1.7 }], replacements: [passage([2, 4], [0.1, 4])] };
    const wav = planned({ ...edits, sampleRate: 44100 });
    const mp3 = planned({ ...edits, sampleRate: 44100, format: "mp3" });
    expect(mp3.segments).toEqual(wav.segments);
    expect([mp3.outputDurationSeconds, mp3.outputFrames]).toEqual([wav.outputDurationSeconds, wav.outputFrames]);
    expect(wav.durationToleranceSeconds).toBe(1 / 44100);
    expect(mp3.durationToleranceSeconds).toBe(0.05);
    expect([mp3.format, mp3.source, wav.format]).toEqual(["mp3", "enhanced", "wav"]);
  });
});

describe("the identity", () => {
  const input: RenderPlanInput = {
    ...base, cuts: [{ start: 0.5, end: 1 }], inserts: [{ at: 6, duration: 1 }],
    replacements: [passage([2, 4], [1, 3], { gainDb: 1, fadeInSeconds: 0.01, fadeOutSeconds: 0.02 }), passage([7, 8], [0, 1], { id: "r2", takeId: "t2" })],
  };
  const identity = (change: (input: RenderPlanInput) => void = () => undefined) => {
    const copy = structuredClone(input);
    change(copy);
    return planned(copy).identity;
  };
  const first = (change: (replacement: Replacement) => void) => identity((copy) => change(copy.replacements![0]!));

  it("is the same for the same export, in whatever order the edits are listed", () => {
    expect(identity()).toBe(identity());
    expect(identity((copy) => { copy.replacements = [...copy.replacements!].reverse(); })).toBe(identity());
    expect(first((r) => { r.takeWords = [{ text: "Hi", start: 1, end: 2 }]; })).toBe(identity()); // captions are not part of the audio
    expect(planned({ replacements: [passage([2, 4], [1, 3])] }).identity)
      .toBe(planned({ replacements: [passage([2, 4], [1, 3], { gainDb: 0, fadeInSeconds: 0, fadeOutSeconds: 0 })] }).identity);
  });

  it("changes with every input", () => {
    const changed: Record<string, string> = {
      duration: identity((c) => { c.durationSeconds = 10.001; }), rate: identity((c) => { c.sampleRate = 44100; }), channels: identity((c) => { c.channels = 2; }),
      format: identity((c) => { c.format = "mp3"; }), source: identity((c) => { c.source = "raw"; }),
      "cut start": identity((c) => { c.cuts = [{ start: 0.501, end: 1 }]; }), "cut end": identity((c) => { c.cuts = [{ start: 0.5, end: 1.001 }]; }), "no cut": identity((c) => { c.cuts = []; }),
      "pause place": identity((c) => { c.inserts = [{ at: 6.001, duration: 1 }]; }), "pause length": identity((c) => { c.inserts = [{ at: 6, duration: 1.001 }]; }),
      "one passage less": identity((c) => { c.replacements = c.replacements!.slice(1); }),
      id: first((r) => { r.id = "r9"; }), take: first((r) => { r.takeId = "t9"; }), "take length": first((r) => { r.takeDurationSeconds = 5.5; }),
      "passage start": first((r) => { r.original.start = 2.001; }), "passage end": first((r) => { r.original.end = 3.999; }),
      "trim start": first((r) => { r.trim.start = 1.001; }), "trim end": first((r) => { r.trim.end = 3.001; }),
      gain: first((r) => { r.gainDb = 1.1; }), "fade in": first((r) => { r.fadeInSeconds = 0.011; }), "fade out": first((r) => { r.fadeOutSeconds = 0.021; }),
    };
    expect(new Set([identity(), ...Object.values(changed)]).size).toBe(Object.keys(changed).length + 1);
    // Even a fade that is cut short either way is a different edit.
    expect(first((r) => { r.fadeInSeconds = 8; })).not.toBe(first((r) => { r.fadeInSeconds = 9; }));
  });
});

describe("what cannot be exported", () => {
  it("is a passage whose take cannot be played, or that uses more of it than there is", () => {
    for (const more of [{ takeId: undefined }, { takeId: "" }, { takeDurationSeconds: undefined }, { takeDurationSeconds: 0 }, { takeDurationSeconds: NaN },
      { trim: { start: 3, end: 5.5 } }, { trim: { start: 6, end: 7 } }, { trim: { start: -1, end: 1 } }, { trim: { start: 2, end: 2 } }, { trim: { start: 2, end: 1 } },
      { trim: { start: 1, end: 1.000001 } }, { trim: undefined }] as Partial<Replacement>[]) {
      expect(refusal({ replacements: [passage([2, 4], [0, 1], more)] }), JSON.stringify(more)).toBe("failed-media");
    }
  });

  it("is passages that overlap each other or a cut", () => {
    expect(refusal({ replacements: [passage([2, 4], [0, 1]), passage([3.9, 5], [0, 1], { id: "r2" })] })).toBe("overlap");
    expect(refusal({ replacements: [passage([3, 3.5], [0, 1]), passage([2, 4], [0, 1], { id: "r2" })] })).toBe("overlap");
    for (const cut of [[1, 2.5], [3.5, 6], [2.5, 3], [1, 6], [2, 4]] as const) {
      expect(refusal({ cuts: [{ start: 0, end: 0.5 }, { start: cut[0], end: cut[1] }], replacements: [passage([2, 4], [0, 1])] }), cut.join("-")).toBe("overlap");
    }
    // Where passages are comes before what plays in them.
    expect(refusal({ replacements: [passage([2, 4], [0, 1], { takeId: undefined }), passage([3, 5], [0, 1], { id: "r2" })] })).toBe("overlap");
  });

  it("is a passage outside the recording, or a recording there is nothing of", () => {
    for (const original of [[9, 11], [10, 12], [-1, 1]] as [number, number][]) expect(refusal({ replacements: [passage(original, [0, 1])] })).toBe("out-of-bounds");
    for (const bad of [{ durationSeconds: 0 }, { durationSeconds: -1 }, { durationSeconds: NaN }, { durationSeconds: Infinity }, { sampleRate: 0 }, { sampleRate: -44100 }, { channels: 0 }]) {
      expect(refusal(bad), JSON.stringify(bad)).toBe("invalid-input");
    }
  });

  it("comes with a message that says which passage and what to do", () => {
    const message = (input: Partial<RenderPlanInput>) => {
      const plan = planReplacementRender({ ...base, durationSeconds: 100, ...input });
      return plan.ok ? undefined : plan.message;
    };
    expect(message({ replacements: [passage([72.34, 74], [0, 1], { takeId: undefined })] }))
      .toBe("The passage re-recorded at 1:12.3 has no take that can be played. Record it again, choose another take or remove it.");
    expect(message({ replacements: [passage([2, 4], [1, 7])] })).toBe(
      "The passage re-recorded at 0:02.0 plays its take from 0:01.0 to 0:07.0, but the take is 0:05.0 long. Trim it again or choose another take.");
    expect(message({ replacements: [passage([59.96, 61], [0, 1])], cuts: [{ start: 60, end: 65 }] })).toMatch(/^The passage re-recorded at 1:00\.0 overlaps the cut from 1:00\.0 to 1:05\.0\./);
  });

  it("never throws, whatever it is given, and leaves its input as it was", () => {
    const nonsense: unknown[] = [undefined, null, 5, "x", [], {}, { ...base, format: "ogg" }, { ...base, source: undefined }, { ...base, cuts: null }, { ...base, cuts: [null] },
      { ...base, cuts: [{ start: NaN, end: 2 }] }, { ...base, inserts: {} }, { ...base, inserts: [{ at: 1 }] }, { ...base, replacements: "r1" }, { ...base, replacements: [null] },
      { ...base, replacements: [{}] }, { ...base, replacements: [{ id: "r", original: { start: 3, end: 3 }, trim: { start: 0, end: 1 } }] },
      { ...base, replacements: [passage([2, 4], [0, 1], { gainDb: NaN })] }, { ...base, replacements: [passage([2, 4], [0, 1], { gainDb: 1e6 })] },
      { ...base, replacements: [passage([2, 4], [0, 1], { fadeInSeconds: "long" as unknown as number })] }];
    for (const input of nonsense) expect(planReplacementRender(input as RenderPlanInput), JSON.stringify(input)).toEqual({ ok: false, reason: "invalid-input", message: expect.any(String) });

    const input = { ...base, cuts: [{ start: 8, end: 9 }, { start: 1, end: 2 }], inserts: [{ at: 7, duration: 1 }, { at: 0, duration: 1 }], replacements: [passage([5, 6], [0, 9], { takeDurationSeconds: 9 }), passage([3, 4], [0, 1])] };
    const copy = structuredClone(input);
    planned(input);
    expect(input).toEqual(copy);
  });
});
