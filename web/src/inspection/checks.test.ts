import { describe, expect, it } from "vitest";
import type { Cut } from "../api/types";
import { toPcm16, wavHeader } from "../recorder/wav";
import type { Decoder } from "../timeline/decode";
import { CATEGORY_LABEL, CHECKS, SILENCE_LEVEL, SilenceFinder, type Recording } from "./checks";
import { readChunks } from "./chunks";
import { InspectionRunner, chunksOf } from "./runner";

const RATE = 1000;
type Sound = "voice" | "silence" | "room" | "offset";
const LEVEL: Record<Sound, (n: number) => number> = {
  voice: (n) => 0.3 * Math.sin((2 * Math.PI * n) / 10),
  silence: () => 0,
  room: (n) => 2 * SILENCE_LEVEL * (n % 2 ? 1 : -1),
  offset: () => 0.05,
};
/** Audio put together from stretches of sound, in seconds. */
function audio(...parts: [Sound, number][]): Float32Array {
  const samples: number[] = [];
  for (const [sound, seconds] of parts) for (let n = 0; n < Math.round(seconds * RATE); n++) samples.push(LEVEL[sound](n));
  return Float32Array.from(samples);
}
/** The long silences in the audio, as [start, end]. */
function silences(channels: Float32Array[], cuts: Cut[] = [], chunkSeconds = 30) {
  const finder = new SilenceFinder(cuts);
  for (const chunk of chunksOf(channels[0]!.length / RATE, chunkSeconds)) {
    finder.push({ chunk, sampleRate: RATE, channels: channels.map((c) => c.subarray(chunk.startSeconds * RATE, chunk.endSeconds * RATE)) });
  }
  return finder.end().map((f) => [f.startSeconds, f.endSeconds]);
}

describe("long silences", () => {
  it("are those longer than a long pause, at the start and end of the recording too", () => {
    const track = audio(["silence", 1.2], ["voice", 2], ["silence", 0.9], ["voice", 1], ["silence", 1], ["voice", 1], ["silence", 1.5], ["voice", 1], ["silence", 3]);
    expect(silences([track])).toEqual([[0, 1.2], [7.1, 8.6], [9.6, 12.6]]);
  });
  it("are one finding when they run across chunks", () => {
    expect(silences([audio(["voice", 3], ["silence", 4], ["voice", 3])], [], 2)).toEqual([[3, 7]]);
  });
  it("need every channel silent, and more quiet than a room", () => {
    const voice = audio(["voice", 4]);
    expect(silences([audio(["silence", 4]), voice])).toEqual([]);
    expect(silences([audio(["voice", 1], ["room", 2], ["voice", 1])])).toEqual([]);
    expect(silences([audio(["voice", 1], ["offset", 2], ["voice", 1])])).toEqual([[1, 3]]); // off center, but still
  });

  describe("with edits", () => {
    const track = audio(["voice", 2], ["silence", 3], ["voice", 2]); // silent from 2 to 5
    it("are not reported once shortened or removed", () => {
      expect(silences([track])).toEqual([[2, 5]]);
      expect(silences([track], [{ start: 2.3, end: 4.7 }])).toEqual([]);
      expect(silences([track], [{ start: 1, end: 6 }])).toEqual([]);
    });
    it("are still reported when what is left is long", () => {
      expect(silences([track], [{ start: 3, end: 3.5 }])).toEqual([[2, 5]]);
      expect(silences([track], [{ start: 0, end: 2.5 }])).toEqual([[2.5, 5]]);
    });
    it("count together when a cut brings them together", () => {
      const cough = audio(["voice", 1], ["silence", 0.7], ["voice", 0.5], ["silence", 0.7], ["voice", 1]);
      expect(silences([cough])).toEqual([]);
      expect(silences([cough], [{ start: 1.7, end: 2.2 }])).toEqual([[1, 2.9]]);
    });
  });
});

describe("CHECKS", () => {
  const noDecoder: Decoder = () => { throw new Error("no decoder for WAV"); };
  /** Runs them the way the editor does, on a WAV file. */
  function scan(samples: Float32Array, cuts: Cut[] = []) {
    const pcm = toPcm16(samples);
    const recording: Recording = {
      cuts,
      read: (ctx, visit) => readChunks(ctx, new Blob([wavHeader(RATE, pcm.byteLength), pcm.buffer as ArrayBuffer]).stream(), noDecoder, visit),
    };
    const runner = new InspectionRunner({ checks: CHECKS.map((check) => ({ id: check.id, run: (ctx) => check.run(ctx, recording) })) });
    return runner.start({ sourceId: "original", revision: "r1", durationSeconds: samples.length / RATE });
  }

  it("have ids of their own, and names for what they find", async () => {
    expect(new Set(CHECKS.map((check) => check.id)).size).toBe(CHECKS.length);
    const { summary } = await scan(audio(["voice", 2], ["silence", 3], ["voice", 2]));
    for (const category of Object.keys(summary.byCategory)) expect(CATEGORY_LABEL).toHaveProperty(category);
  });
  it("find what is in a file as it plays with the edits", async () => {
    const track = audio(["voice", 40], ["silence", 2], ["voice", 40], ["silence", 5]);
    expect(await scan(track)).toMatchObject({
      state: "done", progress: 1, summary: { total: 2, byCategory: { silence: 2 }, partial: false },
      results: { silence: [{ category: "silence", startSeconds: 40, endSeconds: 42 }, { category: "silence", startSeconds: 82, endSeconds: 87 }] },
    });
    expect((await scan(track, [{ start: 40.2, end: 41.8 }, { start: 82, end: 87 }])).summary.total).toBe(0);
  });
  it("fail, rather than find nothing, when the file cannot be read", async () => {
    expect(await scan(new Float32Array(0))).toMatchObject({ state: "done", summary: { total: 0 } }); // no length: nothing to look at
    const broken: Recording = { cuts: [], read: () => Promise.reject(new TypeError("Failed to fetch")) };
    const runner = new InspectionRunner({ checks: CHECKS.map((check) => ({ id: check.id, run: (ctx) => check.run(ctx, broken) })) });
    expect(await runner.start({ sourceId: "original", revision: "r1", durationSeconds: 10 })).toMatchObject({
      state: "error", failedChecks: CHECKS.map((check) => check.id), summary: { partial: true },
    });
  });
});
