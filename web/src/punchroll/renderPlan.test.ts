import { describe, expect, it } from "vitest";
import type { Cut, Insert } from "../api/types";
import { toEditedTime } from "../transcript/cuts";
import { planReplacementRender } from "./renderPlan";
import type { RenderPlan, RenderPlanInput, RenderRefusal, ReplacementInput } from "./renderPlan";

const RATE = 10;
const base = { durationSeconds: 10, sampleRate: RATE, format: "wav", source: "enhanced" } as const;

function planOk(input: RenderPlanInput): RenderPlan {
  const plan = planReplacementRender(input);
  if (!plan.ok) throw new Error(`expected a plan, got ${plan.reason}: ${plan.message}`);
  return plan;
}

function planRefused(input: unknown): RenderRefusal {
  const plan = planReplacementRender(input as RenderPlanInput);
  if (plan.ok) throw new Error("expected a refusal, got a plan");
  return plan;
}

function expectRefusal(input: unknown, reason: RenderRefusal["reason"]) {
  const refusal = planRefused(input);
  expect(refusal.reason).toBe(reason);
  expect(refusal.message.length).toBeGreaterThan(0);
}

/** The default valid replacement: take "t1" (5s), replacing [1, 3) with its first second. */
const rep = (over: Partial<ReplacementInput> = {}): ReplacementInput => ({
  id: over.id ?? "r1",
  takeId: over.takeId ?? "t1",
  takeDurationSeconds: over.takeDurationSeconds ?? 5,
  original: over.original ?? { start: 1, end: 3 },
  trim: over.trim ?? { start: 0, end: 1 },
  gainDb: over.gainDb,
  fadeInSeconds: over.fadeInSeconds,
  fadeOutSeconds: over.fadeOutSeconds,
});

/** Compact per-segment view for geometry comparisons. */
function geometry(plan: RenderPlan) {
  return plan.segments.map((s) => ({
    kind: s.kind,
    ...(s.takeId !== undefined ? { takeId: s.takeId } : {}),
    ...(s.replacementId !== undefined ? { replacementId: s.replacementId } : {}),
    src: [s.sourceStartSeconds, s.sourceEndSeconds],
    out: [s.outputStartSeconds, s.outputEndSeconds],
    frames: [s.outputStartFrame, s.outputEndFrame],
    gain: s.gain,
    fadeIn: s.fadeInSeconds,
    fadeOut: s.fadeOutSeconds,
  }));
}

const source = (srcRange: [number, number], outRange: [number, number], frames: [number, number]) => ({
  kind: "source",
  src: srcRange,
  out: outRange,
  frames,
  gain: 1,
  fadeIn: 0,
  fadeOut: 0,
});
const silence = (at: number, outRange: [number, number], frames: [number, number]) => ({
  kind: "silence",
  src: [at, at],
  out: outRange,
  frames,
  gain: 1,
  fadeIn: 0,
  fadeOut: 0,
});
const take = (takeId: string, replacementId: string, trim: [number, number], outRange: [number, number], frames: [number, number]) => ({
  kind: "take",
  takeId,
  replacementId,
  src: trim,
  out: outRange,
  frames,
  gain: 1,
  fadeIn: 0,
  fadeOut: 0,
});

/** Sample-accurate and contiguous: frames are round(seconds * rate) at shared boundaries. */
function expectContiguous(plan: RenderPlan, sampleRate: number) {
  let cursor = 0;
  for (const s of plan.segments) {
    expect(s.outputStartFrame).toBe(Math.round(s.outputStartSeconds * sampleRate));
    expect(s.outputEndFrame).toBe(Math.round(s.outputEndSeconds * sampleRate));
    expect(s.outputStartFrame).toBe(cursor);
    expect(s.outputEndSeconds).toBeGreaterThan(s.outputStartSeconds);
    cursor = s.outputEndFrame;
  }
  expect(cursor).toBe(plan.outputFrames);
  expect(plan.outputFrames).toBe(Math.round(plan.outputDurationSeconds * sampleRate));
  const last = plan.segments[plan.segments.length - 1];
  if (last) expect(last.outputEndSeconds).toBe(plan.outputDurationSeconds);
}

describe("planReplacementRender", () => {
  describe("old projects and plain source", () => {
    it("plans one source segment for the whole recording", () => {
      const plan = planOk(base);
      expect(plan.format).toBe("wav");
      expect(plan.source).toBe("enhanced");
      expect(plan.outputDurationSeconds).toBe(10);
      expect(plan.outputFrames).toBe(100);
      expect(plan.durationToleranceSeconds).toBe(1 / RATE);
      expect(typeof plan.identity).toBe("string");
      expect(plan.identity.length).toBeGreaterThan(0);
      expect(geometry(plan)).toEqual([source([0, 10], [0, 10], [0, 100])]);
      expectContiguous(plan, RATE);
    });

    it("plans cuts without replacements as plain source", () => {
      const plan = planOk({ ...base, cuts: [{ start: 1, end: 2 }] });
      expect(plan.segments.every((s) => s.kind === "source")).toBe(true);
      expect(plan.outputDurationSeconds).toBe(9);
      expect(geometry(plan)).toEqual([
        source([0, 1], [0, 1], [0, 10]),
        source([2, 10], [1, 9], [10, 90]),
      ]);
    });

    it("treats absent optional lists as empty", () => {
      const plain = planOk(base);
      const explicit = planOk({ ...base, cuts: [], inserts: [], replacements: [] });
      expect(explicit.identity).toBe(plain.identity);
      expect(geometry(explicit)).toEqual(geometry(plain));
    });
  });

  describe("cuts and inserts", () => {
    it("removes cuts and plays inserts at their source point", () => {
      const plan = planOk({ ...base, cuts: [{ start: 1, end: 2 }], inserts: [{ at: 5, duration: 1 }] });
      expect(plan.outputDurationSeconds).toBe(10);
      expect(plan.outputFrames).toBe(100);
      expect(geometry(plan)).toEqual([
        source([0, 1], [0, 1], [0, 10]),
        source([2, 5], [1, 4], [10, 40]),
        silence(5, [4, 5], [40, 50]),
        source([5, 10], [5, 10], [50, 100]),
      ]);
      expectContiguous(plan, RATE);
    });

    it("drops an insert strictly inside a cut", () => {
      const plan = planOk({ ...base, cuts: [{ start: 1, end: 3 }], inserts: [{ at: 2, duration: 1 }] });
      expect(plan.outputDurationSeconds).toBe(8);
      expect(geometry(plan)).toEqual([
        source([0, 1], [0, 1], [0, 10]),
        source([3, 10], [1, 8], [10, 80]),
      ]);
    });

    it("keeps inserts at a cut's edges, playing at the join", () => {
      const plan = planOk({
        ...base,
        cuts: [{ start: 1, end: 3 }],
        inserts: [{ at: 1, duration: 0.5 }, { at: 3, duration: 0.5 }],
      });
      expect(plan.outputDurationSeconds).toBe(9);
      expect(geometry(plan)).toEqual([
        source([0, 1], [0, 1], [0, 10]),
        silence(1, [1, 1.5], [10, 15]),
        silence(3, [1.5, 2], [15, 20]),
        source([3, 10], [2, 9], [20, 90]),
      ]);
      expectContiguous(plan, RATE);
    });

    it("drops inserts with non-positive duration", () => {
      const plan = planOk({ ...base, inserts: [{ at: 5, duration: 0 }, { at: 6, duration: -2 }] });
      expect(plan.outputDurationSeconds).toBe(10);
      expect(geometry(plan)).toEqual([source([0, 10], [0, 10], [0, 100])]);
    });

    it("plays an insert at or past the end at the end", () => {
      for (const at of [10, 15]) {
        const plan = planOk({ ...base, inserts: [{ at, duration: 1 }] });
        expect(plan.outputDurationSeconds).toBe(11);
        expect(geometry(plan)).toEqual([
          source([0, 10], [0, 10], [0, 100]),
          silence(10, [10, 11], [100, 110]),
        ]);
      }
    });

    it("clamps cuts at zero, drops empty cuts and ignores cuts past the end", () => {
      const plan = planOk({
        ...base,
        cuts: [{ start: -5, end: 2 }, { start: 4, end: 4 }, { start: 15, end: 20 }],
      });
      expect(plan.outputDurationSeconds).toBe(8);
      expect(geometry(plan)).toEqual([source([2, 10], [0, 8], [0, 80])]);
    });

    it("stays aligned with the caption timeline (toEditedTime)", () => {
      const scenarios: { cuts: Cut[]; inserts: Insert[] }[] = [
        { cuts: [{ start: 1, end: 2 }], inserts: [{ at: 5, duration: 1 }] },
        { cuts: [{ start: 1, end: 3 }], inserts: [{ at: 1, duration: 0.5 }, { at: 3, duration: 0.5 }] },
        { cuts: [{ start: 1, end: 2 }], inserts: [{ at: 2, duration: 1 }] },
        { cuts: [{ start: 1, end: 3 }], inserts: [{ at: 2, duration: 1 }] },
      ];
      for (const { cuts, inserts } of scenarios) {
        const plan = planOk({ ...base, cuts, inserts });
        for (const s of plan.segments) {
          if (s.kind !== "source") continue;
          expect(s.outputStartSeconds).toBeCloseTo(toEditedTime(cuts, s.sourceStartSeconds, inserts), 9);
        }
        expect(plan.outputDurationSeconds).toBeCloseTo(toEditedTime(cuts, base.durationSeconds, inserts), 9);
      }
    });

    it("allows cutting everything, planning an empty output", () => {
      const plan = planOk({ ...base, cuts: [{ start: 0, end: 10 }], inserts: [{ at: 5, duration: 1 }] });
      expect(plan.segments).toEqual([]);
      expect(plan.outputDurationSeconds).toBe(0);
      expect(plan.outputFrames).toBe(0);
      expectContiguous(plan, RATE);
    });
  });

  describe("replacements", () => {
    it("substitutes a shorter take and shifts everything after", () => {
      const plan = planOk({ ...base, replacements: [rep()] });
      expect(plan.outputDurationSeconds).toBe(9);
      expect(plan.outputFrames).toBe(90);
      expect(geometry(plan)).toEqual([
        source([0, 1], [0, 1], [0, 10]),
        take("t1", "r1", [0, 1], [1, 2], [10, 20]),
        source([3, 10], [2, 9], [20, 90]),
      ]);
      expectContiguous(plan, RATE);
    });

    it("substitutes a longer take", () => {
      const plan = planOk({ ...base, replacements: [rep({ trim: { start: 0, end: 4 } })] });
      expect(plan.outputDurationSeconds).toBe(12);
      expect(geometry(plan)).toEqual([
        source([0, 1], [0, 1], [0, 10]),
        take("t1", "r1", [0, 4], [1, 5], [10, 50]),
        source([3, 10], [5, 12], [50, 120]),
      ]);
    });

    it("plans a replacement at the very start of the recording", () => {
      const plan = planOk({ ...base, replacements: [rep({ original: { start: 0, end: 2 } })] });
      expect(plan.outputDurationSeconds).toBe(9);
      expect(geometry(plan)).toEqual([
        take("t1", "r1", [0, 1], [0, 1], [0, 10]),
        source([2, 10], [1, 9], [10, 90]),
      ]);
    });

    it("applies gainDb as linear gain on the take only", () => {
      const plan = planOk({
        ...base,
        inserts: [{ at: 5, duration: 1 }],
        replacements: [rep({ gainDb: 6 })],
      });
      const takeSegment = plan.segments.find((s) => s.kind === "take");
      expect(takeSegment).toBeDefined();
      expect(takeSegment!.gain).toBeCloseTo(10 ** (6 / 20), 12);
      for (const s of plan.segments) {
        if (s.kind === "take") continue;
        expect(s.gain).toBe(1);
        expect(s.fadeInSeconds).toBe(0);
        expect(s.fadeOutSeconds).toBe(0);
      }
      const gainOf = (gainDb?: number) =>
        planOk({ ...base, replacements: [rep(gainDb === undefined ? {} : { gainDb })] }).segments.find((s) => s.kind === "take")!.gain;
      expect(gainOf(-6)).toBeCloseTo(10 ** (-6 / 20), 12);
      expect(gainOf(0)).toBe(1);
      expect(gainOf()).toBe(1);
    });

    it("clamps fades to half the take segment", () => {
      const fades = (fadeInSeconds: number, fadeOutSeconds: number) => {
        const plan = planOk({ ...base, replacements: [rep({ trim: { start: 0, end: 2 }, fadeInSeconds, fadeOutSeconds })] });
        const s = plan.segments.find((seg) => seg.kind === "take")!;
        return [s.fadeInSeconds, s.fadeOutSeconds];
      };
      expect(fades(5, 0.5)).toEqual([1, 0.5]); // the take is 2s, so fades clamp to 1s
      expect(fades(-1, 0)).toEqual([0, 0]);
      expect(fades(0.25, 0.75)).toEqual([0.25, 0.75]);
    });

    it("drops inserts strictly inside replaced audio and keeps edge inserts", () => {
      const plan = planOk({
        ...base,
        replacements: [rep({ original: { start: 2, end: 4 } })],
        inserts: [{ at: 2, duration: 0.5 }, { at: 3, duration: 0.5 }, { at: 4, duration: 0.5 }],
      });
      expect(plan.outputDurationSeconds).toBe(10);
      expect(geometry(plan)).toEqual([
        source([0, 2], [0, 2], [0, 20]),
        silence(2, [2, 2.5], [20, 25]),
        take("t1", "r1", [0, 1], [2.5, 3.5], [25, 35]),
        silence(4, [3.5, 4], [35, 40]),
        source([4, 10], [4, 10], [40, 100]),
      ]);
      expectContiguous(plan, RATE);
    });

    it("combines cuts, inserts and several replacements", () => {
      const plan = planOk({
        ...base,
        cuts: [{ start: 1, end: 2 }],
        inserts: [{ at: 6, duration: 1 }],
        replacements: [
          rep({ id: "r1", original: { start: 3, end: 5 }, trim: { start: 1, end: 3 } }),
          rep({ id: "r2", takeId: "t2", takeDurationSeconds: 4, original: { start: 7, end: 8 }, trim: { start: 0, end: 2.5 } }),
        ],
      });
      expect(plan.outputDurationSeconds).toBe(11.5);
      expect(plan.outputFrames).toBe(115);
      expect(geometry(plan)).toEqual([
        source([0, 1], [0, 1], [0, 10]),
        source([2, 3], [1, 2], [10, 20]),
        take("t1", "r1", [1, 3], [2, 4], [20, 40]),
        source([5, 6], [4, 5], [40, 50]),
        silence(6, [5, 6], [50, 60]),
        source([6, 7], [6, 7], [60, 70]),
        take("t2", "r2", [0, 2.5], [7, 9.5], [70, 95]),
        source([8, 10], [9.5, 11.5], [95, 115]),
      ]);
      expectContiguous(plan, RATE);
    });

    it("allows replacements and cuts that touch at an edge", () => {
      const touching = planOk({
        ...base,
        replacements: [rep({ id: "r1", original: { start: 1, end: 2 } }), rep({ id: "r2", original: { start: 2, end: 3 } })],
      });
      expect(touching.outputDurationSeconds).toBe(10);
      expect(geometry(touching)).toEqual([
        source([0, 1], [0, 1], [0, 10]),
        take("t1", "r1", [0, 1], [1, 2], [10, 20]),
        take("t1", "r2", [0, 1], [2, 3], [20, 30]),
        source([3, 10], [3, 10], [30, 100]),
      ]);
      const againstCut = planOk({ ...base, cuts: [{ start: 1, end: 2 }], replacements: [rep({ original: { start: 2, end: 3 } })] });
      expect(againstCut.outputDurationSeconds).toBe(9);
      expect(geometry(againstCut)).toEqual([
        source([0, 1], [0, 1], [0, 10]),
        take("t1", "r1", [0, 1], [1, 2], [10, 20]),
        source([3, 10], [2, 9], [20, 90]),
      ]);
    });
  });

  describe("format, source and sample rate", () => {
    it("plans the same geometry for wav and mp3 with codec-aware tolerances", () => {
      const input: RenderPlanInput = {
        ...base,
        cuts: [{ start: 1, end: 2 }],
        inserts: [{ at: 5, duration: 1 }],
        replacements: [rep({ original: { start: 3, end: 5 } })],
      };
      const wav = planOk(input);
      const mp3 = planOk({ ...input, format: "mp3" });
      expect(wav.format).toBe("wav");
      expect(mp3.format).toBe("mp3");
      expect(geometry(mp3)).toEqual(geometry(wav));
      expect(mp3.outputDurationSeconds).toBe(wav.outputDurationSeconds);
      expect(mp3.outputFrames).toBe(wav.outputFrames);
      expect(wav.durationToleranceSeconds).toBe(1 / RATE);
      expect(mp3.durationToleranceSeconds).toBe(0.05);
      expect(mp3.identity).not.toBe(wav.identity);
    });

    it("echoes raw and enhanced sources and separates their identities", () => {
      const enhanced = planOk(base);
      const raw = planOk({ ...base, source: "raw" });
      expect(raw.source).toBe("raw");
      expect(enhanced.source).toBe("enhanced");
      expect(geometry(raw)).toEqual(geometry(enhanced));
      expect(raw.identity).not.toBe(enhanced.identity);
    });

    it("is sample-accurate at a real sample rate", () => {
      const plan = planOk({
        durationSeconds: 10,
        sampleRate: 44100,
        format: "wav",
        source: "raw",
        cuts: [{ start: 1.5, end: 2.5 }],
      });
      expect(plan.durationToleranceSeconds).toBe(1 / 44100);
      expect(plan.outputDurationSeconds).toBe(9);
      expect(plan.outputFrames).toBe(396900);
      expect(geometry(plan)).toEqual([
        source([0, 1.5], [0, 1.5], [0, 66150]),
        source([2.5, 10], [1.5, 9], [66150, 396900]),
      ]);
      expectContiguous(plan, 44100);
    });
  });

  describe("identity", () => {
    const identityBase: RenderPlanInput = {
      durationSeconds: 10,
      sampleRate: RATE,
      format: "wav",
      source: "enhanced",
      cuts: [{ start: 1, end: 2 }],
      inserts: [{ at: 8, duration: 1 }],
      replacements: [
        {
          id: "r1",
          takeId: "t1",
          takeDurationSeconds: 5,
          original: { start: 3, end: 5 },
          trim: { start: 0, end: 1 },
          gainDb: 2,
          fadeInSeconds: 0.25,
          fadeOutSeconds: 0.5,
        },
      ],
    };

    it("is deterministic and independent of key order", () => {
      const first = planOk(identityBase).identity;
      expect(planOk(identityBase).identity).toBe(first);
      expect(planOk(JSON.parse(JSON.stringify(identityBase)) as RenderPlanInput).identity).toBe(first);
      const a = planOk({ ...base, cuts: [{ start: 1, end: 2 }] });
      const b = planOk({ ...base, cuts: [{ end: 2, start: 1 }] });
      expect(a.identity).toBe(b.identity);
    });

    it("treats an absent optional as its default", () => {
      const plain = planOk(base).identity;
      expect(planOk({ ...base, cuts: [], inserts: [], replacements: [] }).identity).toBe(plain);
      expect(planOk({ ...base, channels: 1 }).identity).toBe(plain);
      const bare: ReplacementInput = { id: "r1", takeId: "t1", takeDurationSeconds: 5, original: { start: 3, end: 5 }, trim: { start: 0, end: 1 } };
      const withDefaults = planOk({ ...base, replacements: [{ ...bare, gainDb: 0, fadeInSeconds: 0, fadeOutSeconds: 0 }] }).identity;
      expect(planOk({ ...base, replacements: [bare] }).identity).toBe(withDefaults);
    });

    it("changes with any change to a planned input", () => {
      const baseIdentity = planOk(identityBase).identity;
      const r1 = identityBase.replacements![0]!;
      const perturbations: [string, RenderPlanInput][] = [
        ["durationSeconds", { ...identityBase, durationSeconds: 11 }],
        ["sampleRate", { ...identityBase, sampleRate: 44100 }],
        ["channels", { ...identityBase, channels: 2 }],
        ["format", { ...identityBase, format: "mp3" }],
        ["source", { ...identityBase, source: "raw" }],
        ["a cut added", { ...identityBase, cuts: [{ start: 1, end: 2 }, { start: 6, end: 7 }] }],
        ["a cut changed", { ...identityBase, cuts: [{ start: 1, end: 2.5 }] }],
        ["an insert added", { ...identityBase, inserts: [{ at: 8, duration: 1 }, { at: 6, duration: 0.5 }] }],
        ["an insert changed", { ...identityBase, inserts: [{ at: 8, duration: 2 }] }],
        [
          "a replacement added",
          {
            ...identityBase,
            replacements: [r1, { id: "r2", takeId: "t2", takeDurationSeconds: 4, original: { start: 6, end: 7 }, trim: { start: 0, end: 1 } }],
          },
        ],
        ["replacement id", { ...identityBase, replacements: [{ ...r1, id: "rX" }] }],
        ["replacement takeId", { ...identityBase, replacements: [{ ...r1, takeId: "t2" }] }],
        ["replacement takeDurationSeconds", { ...identityBase, replacements: [{ ...r1, takeDurationSeconds: 6 }] }],
        ["replacement original.start", { ...identityBase, replacements: [{ ...r1, original: { start: 3.5, end: 5 } }] }],
        ["replacement original.end", { ...identityBase, replacements: [{ ...r1, original: { start: 3, end: 5.5 } }] }],
        ["replacement trim.start", { ...identityBase, replacements: [{ ...r1, trim: { start: 0.5, end: 1 } }] }],
        ["replacement trim.end", { ...identityBase, replacements: [{ ...r1, trim: { start: 0, end: 1.5 } }] }],
        ["replacement gainDb", { ...identityBase, replacements: [{ ...r1, gainDb: 3 }] }],
        ["replacement fadeInSeconds", { ...identityBase, replacements: [{ ...r1, fadeInSeconds: 0.5 }] }],
        ["replacement fadeOutSeconds", { ...identityBase, replacements: [{ ...r1, fadeOutSeconds: 0.75 }] }],
      ];
      for (const [label, input] of perturbations) {
        expect(planOk(input).identity, label).not.toBe(baseIdentity);
      }
    });

    it("changes when the take changes", () => {
      const planned = (trim: { start: number; end: number }) => planOk({ ...base, replacements: [rep({ trim })] });
      const short = planned({ start: 0, end: 1 });
      const long = planned({ start: 0, end: 2 });
      expect(short.identity).not.toBe(long.identity);
      expect(short.outputDurationSeconds).toBe(9);
      expect(long.outputDurationSeconds).toBe(10);
      const otherTake = planOk({ ...base, replacements: [rep({ takeId: "t2" })] });
      expect(otherTake.identity).not.toBe(short.identity);
    });
  });

  describe("refusals", () => {
    it("refuses non-positive or non-finite duration and sample rate", () => {
      for (const durationSeconds of [0, -5, NaN, Infinity]) {
        expectRefusal({ ...base, durationSeconds }, "invalid-input");
      }
      for (const sampleRate of [0, -44100, NaN, Infinity]) {
        expectRefusal({ ...base, sampleRate }, "invalid-input");
      }
    });

    it("refuses bad channels, format and source", () => {
      expectRefusal({ ...base, channels: 0 }, "invalid-input");
      expectRefusal({ ...base, channels: 1.5 }, "invalid-input");
      expectRefusal({ ...base, channels: -2 }, "invalid-input");
      expectRefusal({ ...base, format: "ogg" }, "invalid-input");
      expectRefusal({ ...base, source: "mid" }, "invalid-input");
    });

    it("refuses malformed cuts, inserts and replacement lists", () => {
      expectRefusal({ ...base, cuts: "nope" }, "invalid-input");
      expectRefusal({ ...base, cuts: [{ start: 1, end: NaN }] }, "invalid-input");
      expectRefusal({ ...base, cuts: [{ start: "a", end: 2 }] }, "invalid-input");
      expectRefusal({ ...base, cuts: [null] }, "invalid-input");
      expectRefusal({ ...base, inserts: "nope" }, "invalid-input");
      expectRefusal({ ...base, inserts: [{ at: 5 }] }, "invalid-input");
      expectRefusal({ ...base, inserts: [{ at: NaN, duration: 1 }] }, "invalid-input");
      expectRefusal({ ...base, replacements: "nope" }, "invalid-input");
      expectRefusal({ ...base, replacements: [null] }, "invalid-input");
      expectRefusal({ ...base, replacements: [42] }, "invalid-input");
      expectRefusal({ ...base, replacements: [{ id: "" }] }, "invalid-input");
      expectRefusal({ ...base, replacements: [{ id: "r1" }] }, "invalid-input");
      expectRefusal({ ...base, replacements: [{ id: "r1", original: { start: 1, end: 2 } }] }, "invalid-input");
    });

    it("refuses missing or unusable take media as failed-media", () => {
      // No takeId.
      expectRefusal({ ...base, replacements: [{ id: "r1", original: { start: 1, end: 2 }, trim: { start: 0, end: 1 } }] }, "failed-media");
      // No takeDurationSeconds.
      expectRefusal({ ...base, replacements: [{ id: "r1", takeId: "t1", original: { start: 1, end: 2 }, trim: { start: 0, end: 1 } }] }, "failed-media");
      expectRefusal({ ...base, replacements: [rep({ takeDurationSeconds: 0 })] }, "failed-media");
      expectRefusal({ ...base, replacements: [rep({ takeDurationSeconds: -3 })] }, "failed-media");
      // Trim outside the take.
      expectRefusal({ ...base, replacements: [rep({ trim: { start: -1, end: 1 } })] }, "failed-media");
      expectRefusal({ ...base, replacements: [rep({ trim: { start: 0, end: 6 } })] }, "failed-media");
      // Empty or inverted trim.
      expectRefusal({ ...base, replacements: [rep({ trim: { start: 1, end: 1 } })] }, "failed-media");
      expectRefusal({ ...base, replacements: [rep({ trim: { start: 2, end: 1 } })] }, "failed-media");
    });

    it("refuses replacements outside the recording as out-of-range", () => {
      expectRefusal({ ...base, replacements: [rep({ original: { start: -1, end: 2 } })] }, "out-of-range");
      expectRefusal({ ...base, replacements: [rep({ original: { start: 8, end: 12 } })] }, "out-of-range");
      expectRefusal({ ...base, replacements: [rep({ original: { start: 2, end: 2 } })] }, "out-of-range");
      expectRefusal({ ...base, replacements: [rep({ original: { start: 3, end: 1 } })] }, "out-of-range");
    });

    it("refuses overlapping replacements and replacements overlapping cuts", () => {
      expectRefusal(
        { ...base, replacements: [rep({ id: "r1", original: { start: 1, end: 3 } }), rep({ id: "r2", original: { start: 2, end: 4 } })] },
        "overlap",
      );
      expectRefusal({ ...base, cuts: [{ start: 2, end: 4 }], replacements: [rep({ original: { start: 1, end: 3 } })] }, "overlap");
      expectRefusal({ ...base, cuts: [{ start: 0, end: 2 }], replacements: [rep({ original: { start: 1, end: 3 } })] }, "overlap");
    });

    it("refuses non-finite gain and fade times", () => {
      expectRefusal({ ...base, replacements: [rep({ gainDb: NaN })] }, "invalid-input");
      expectRefusal({ ...base, replacements: [rep({ fadeInSeconds: Infinity })] }, "invalid-input");
      expectRefusal({ ...base, replacements: [rep({ fadeOutSeconds: NaN })] }, "invalid-input");
    });

    it("never throws, whatever the input", () => {
      const inputs: unknown[] = [
        null,
        undefined,
        42,
        "x",
        [],
        {},
        { durationSeconds: 10 },
        { ...base, cuts: [{ start: 1 }] },
        { ...base, replacements: [{ id: "r1", original: { start: 1, end: 2 }, trim: { start: 0, end: 1 }, takeId: "t1", takeDurationSeconds: 5, gainDb: NaN }] },
      ];
      for (const input of inputs) {
        let result: ReturnType<typeof planReplacementRender> | undefined;
        expect(() => {
          result = planReplacementRender(input as RenderPlanInput);
        }).not.toThrow();
        expect(result!.ok).toBe(false);
      }
    });
  });

  describe("sample accuracy across scenarios", () => {
    it("keeps every plan contiguous and sample-accurate", () => {
      const scenarios: RenderPlanInput[] = [
        base,
        { ...base, cuts: [{ start: 1, end: 2 }], inserts: [{ at: 5, duration: 1 }] },
        { ...base, replacements: [rep()] },
        { ...base, replacements: [rep({ trim: { start: 0, end: 4 } })] },
        {
          ...base,
          cuts: [{ start: 1, end: 2 }],
          inserts: [{ at: 6, duration: 1 }],
          replacements: [
            rep({ id: "r1", original: { start: 3, end: 5 }, trim: { start: 1, end: 3 } }),
            rep({ id: "r2", takeId: "t2", takeDurationSeconds: 4, original: { start: 7, end: 8 }, trim: { start: 0, end: 2.5 } }),
          ],
        },
        { ...base, inserts: [{ at: 15, duration: 1 }] },
        { ...base, cuts: [{ start: 0, end: 10 }] },
        { durationSeconds: 10, sampleRate: 44100, format: "mp3", source: "raw", cuts: [{ start: 1.5, end: 2.5 }], inserts: [{ at: 4, duration: 0.25 }] },
      ];
      for (const input of scenarios) {
        const plan = planOk(input);
        expectContiguous(plan, input.sampleRate);
      }
    });
  });
});
