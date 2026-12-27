// The generated WAV and caption file, checked against times worked out by hand and a WAV reader of the test's own.
//
// In most tests a sample's value says where it came from: frame n of the recording holds n, frame n of a take holds
// -(n + 1). So what the file holds can be read back frame by frame.
import { describe, expect, it } from "vitest";
import type { Word } from "../api/types";
import { pcmSeconds, readWav, retakeFiles, spliceTake, toPcm, voiceSpan, wordsForTake, type Pcm } from "./retakeFiles";
import { RetakeWorkflow } from "./retakeWorkflow";

const RATE = 1000;
/** Half a 10 ms crossfade at that rate, in frames: samples nearer than this to a join are a mix. */
const FADE = 5;
const w = (text: string, start: number, end: number): Word => ({ text, start, end });
const pcm = (frames: number, value: (n: number, channel: number) => number, sampleRate = RATE, channels = 1): Pcm =>
  ({ sampleRate, channels, samples: Int16Array.from({ length: frames * channels }, (_, i) => value(Math.floor(i / channels), i % channels)) });
const recordingOf = (seconds: number) => pcm(seconds * RATE, (n) => n);
const takeOf = (seconds: number) => pcm(seconds * RATE, (n) => -(n + 1));

/** Reads a 16-bit PCM WAV with a plain 44-byte header, by the format's own definition. */
async function parse(file: File) {
  const bytes = await file.arrayBuffer();
  const view = new DataView(bytes);
  const text = (at: number) => String.fromCharCode(...new Uint8Array(bytes, at, 4));
  expect([text(0), text(8), text(12), text(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
  expect(view.getUint32(4, true), "RIFF size").toBe(bytes.byteLength - 8);
  expect(view.getUint32(40, true), "data size").toBe(bytes.byteLength - 44);
  expect([view.getUint16(20, true), view.getUint16(34, true)], "16-bit PCM").toEqual([1, 16]);
  const channels = view.getUint16(22, true);
  const rate = view.getUint32(24, true);
  expect(view.getUint32(28, true), "bytes per second").toBe(rate * channels * 2);
  const samples = Array.from({ length: (bytes.byteLength - 44) / 2 }, (_, i) => view.getInt16(44 + i * 2, true));
  return { channels, rate, samples, seconds: samples.length / channels / rate };
}
const join = (parts: readonly Int16Array[]) => parts.flatMap((part) => [...part]);
/** Frames from..to of a file, checked one by one. */
const expectFrames = (samples: readonly number[], from: number, to: number, value: (n: number) => number) => {
  const wrong = Array.from({ length: to - from }, (_, k) => from + k).find((n) => samples[n] !== value(n));
  expect(wrong === undefined ? "all as expected" : `frame ${wrong} is ${samples[wrong]}, not ${value(wrong)}`).toBe("all as expected");
};

describe("the whole journey", () => {
  // Ten seconds. "two three" is read again, twice.
  const words = [w("One", 0.5, 1.5), w("two", 2, 2.75), w("three", 3, 4), w("four.", 4.5, 5), w("Five.", 8, 9.5)];
  const recording = recordingOf(10);
  const first = takeOf(3);
  const second = pcm(2.6 * RATE, (n) => -(n + 10_001)); // another recording, not a copy of the first

  const recorded = () => {
    const workflow = new RetakeWorkflow(pcmSeconds(recording), words);
    workflow.permissionDenied(); // the microphone was blocked at first
    workflow.select(2, 4);
    workflow.addTake({ id: "first", durationSeconds: pcmSeconds(first), words: [w("TWO", 0.75, 1.25), w("THREE", 1.5, 2.5)] });
    workflow.addTake({ id: "second", durationSeconds: pcmSeconds(second), words: [w("2", 0.2, 0.6), w("3", 1, 2.4)] });
    workflow.trimTake("first", 0.5, 2); //    keeps 1.5 s
    workflow.trimTake("second", 0.1, 2.5); // keeps 2.4 s
    return workflow;
  };

  it("writes the first take in the passage's place, half a second shorter, with captions to match", async () => {
    const workflow = recorded();
    expect(workflow.compare("first")!.deltaSeconds).toBe(-0.5);
    workflow.commit("first");
    const { audio, captions } = retakeFiles(workflow, recording, first, "episode");
    expect([audio.name, audio.type, captions.name, captions.type]).toEqual(["episode.wav", "audio/wav", "episode.srt", "application/x-subrip"]);

    const wav = await parse(audio);
    expect(wav).toMatchObject({ rate: RATE, channels: 1, seconds: 10 - 2 + 1.5 });
    expect(wav.seconds).toBe(workflow.exportPlan("wav").durationSeconds);
    expectFrames(wav.samples, 0, 2000 - FADE, (n) => n); //                               0 to 2 s: the recording
    expectFrames(wav.samples, 2000 + FADE, 3500 - FADE, (n) => -(500 + n - 2000 + 1)); // 2 to 3.5 s: the take from its 0.5 s on
    expectFrames(wav.samples, 3500 + FADE, 9500, (n) => 4000 + n - 3500); //              then the recording from its 4 s on

    // TWO: 2 + 0.75 - 0.5. THREE: 2 + 1.5 - 0.5, cut off with the take at 3.5. After it all is 0.5 s earlier.
    expect(await captions.text()).toBe([
      "1", "00:00:00,500 --> 00:00:04,500", "One TWO THREE four.", "",
      "2", "00:00:07,500 --> 00:00:09,000", "Five.", "",
    ].join("\n"));
  });

  it("writes the second take instead after switching to it and a reload, 0.4 s longer", async () => {
    const before = recorded();
    before.commit("first");
    before.commit("second");
    const workflow = RetakeWorkflow.restore(before.serialize());
    const { audio, captions } = retakeFiles(workflow, recording, second, "episode");
    const wav = await parse(audio);
    expect(wav.seconds).toBe(10.4);
    expectFrames(wav.samples, 0, 2000 - FADE, (n) => n);
    expectFrames(wav.samples, 2000 + FADE, 4400 - FADE, (n) => -(100 + n - 2000 + 10_001));
    expectFrames(wav.samples, 4400 + FADE, 10_400, (n) => 4000 + n - 4400);
    // 2: from 2 + 0.2 - 0.1. 3: to 2 + 2.4 - 0.1. "Five.": 8.4 to 9.9. (A cue is broken off after a sentence.)
    expect(await captions.text()).toBe([
      "1", "00:00:00,500 --> 00:00:05,400", "One 2 3 four.", "",
      "2", "00:00:08,400 --> 00:00:09,900", "Five.", "",
    ].join("\n"));
  });

  it("writes the original again after reverting, sample for sample", async () => {
    const workflow = recorded();
    workflow.commit("second");
    workflow.revert();
    const { audio, captions } = retakeFiles(workflow, recording, undefined, "episode");
    const wav = await parse(audio);
    expect(wav.seconds).toBe(10);
    expectFrames(wav.samples, 0, 10_000, (n) => n);
    expect(await captions.text()).toBe([
      "1", "00:00:00,500 --> 00:00:05,000", "One two three four.", "",
      "2", "00:00:08,000 --> 00:00:09,500", "Five.", "",
    ].join("\n"));
  });

  it("does not pass the original off as a take whose audio is gone", () => {
    const workflow = recorded();
    workflow.commit("first");
    expect(() => retakeFiles(workflow, recording, undefined, "episode")).toThrow(/missing/);
  });
});

describe("spliceTake", () => {
  it("is exactly as long as the times say, at the start, the end and everywhere between", () => {
    const recording = recordingOf(4);
    const take = takeOf(2);
    const cases: [string, { start: number; end: number }, { start: number; end: number }][] = [
      ["in the middle", { start: 1, end: 2 }, { start: 0.5, end: 1.25 }],
      ["at the very start", { start: 0, end: 1 }, { start: 0, end: 2 }],
      ["at the very end", { start: 3, end: 4 }, { start: 0, end: 2 }],
      ["all of it", { start: 0, end: 4 }, { start: 0.25, end: 1 }],
      ["next to the start, less than a crossfade in", { start: 0.002, end: 1 }, { start: 0, end: 1 }],
      ["a kept part shorter than a crossfade", { start: 1, end: 2 }, { start: 1, end: 1.003 }],
    ];
    for (const [name, passage, trim] of cases) {
      const samples = join(spliceTake(recording, passage, take, trim));
      const kept = Math.round((trim.end - trim.start) * RATE);
      expect(samples.length, name).toBe(4000 - Math.round((passage.end - passage.start) * RATE) + kept);
      expectFrames(samples, 0, Math.max(0, passage.start * RATE - FADE), (n) => n);
      const after = passage.start * RATE + kept;
      expectFrames(samples, after + FADE, samples.length, (n) => Math.round(passage.end * RATE) + n - after);
      expectFrames(samples, passage.start * RATE + FADE, after - FADE, (n) => -(Math.round(trim.start * RATE) + n - passage.start * RATE + 1));
    }
  });

  it("does not click: the joins are crossfaded", () => {
    const recording = pcm(48_000, () => 12_000, 48_000);
    const take = pcm(48_000, () => -12_000, 48_000);
    const samples = join(spliceTake(recording, { start: 0.25, end: 0.5 }, take, { start: 0.25, end: 0.75 }));
    const step = samples.reduce((max, x, i) => Math.max(max, i ? Math.abs(x - samples[i - 1]!) : 0), 0);
    expect(step, "a hard cut would step by 24000").toBeLessThan(200);
    expect(Math.min(...samples)).toBe(-12_000);
  });

  it("mixes in what each side has just past the join, at equal power", () => {
    // With a silent take what is left of the recording can be seen: it runs on into the passage as it fades out, and
    // comes back from just before the passage's end.
    const recording = pcm(4000, (n) => n);
    const samples = join(spliceTake(recording, { start: 1, end: 3 }, pcm(1000, () => 0), { start: 0.25, end: 0.75 }));
    const angle = (k: number) => ((Math.PI / 2) * (k + 0.5)) / 10; // ten frames, five on either side
    expect(samples.slice(993, 1007)).toEqual([993, 994, ...Array.from({ length: 10 }, (_, k) => Math.round((995 + k) * Math.cos(angle(k)))), 0, 0]);
    expect(samples.slice(1493, 1507)).toEqual([0, 0, ...Array.from({ length: 10 }, (_, k) => Math.round((2995 + k) * Math.sin(angle(k)))), 3005, 3006]);
  });

  it("stays in range where two loud sides overlap", () => {
    const loud = pcm(1000, () => 32_767);
    const samples = join(spliceTake(loud, { start: 0.25, end: 0.5 }, loud, { start: 0.25, end: 0.75 }));
    expect(Math.min(...samples)).toBe(32_767);
  });

  it("puts a mono take on both channels of a stereo recording", () => {
    const stereo = pcm(3000, (n, channel) => (channel ? n + 10_000 : n), RATE, 2);
    const samples = join(spliceTake(stereo, { start: 1, end: 2 }, takeOf(1), { start: 0, end: 0.5 }));
    expect(samples.length).toBe(2 * 2500);
    expect(samples.slice(0, 4)).toEqual([0, 10_000, 1, 10_001]);
    expect(samples.slice(2 * 1200, 2 * 1200 + 4)).toEqual([-201, -201, -202, -202]);
    expect(samples.slice(-2)).toEqual([2999, 12_999]);
  });

  it("does not copy a long recording: what is around the passage is a view of it", () => {
    const recording = recordingOf(10);
    const [before, , after] = spliceTake(recording, { start: 4, end: 5 }, takeOf(1), { start: 0, end: 1 });
    expect(before!.buffer).toBe(recording.samples.buffer);
    expect(after!.buffer).toBe(recording.samples.buffer);
  });
});

describe("readWav", () => {
  const file = (bits: number, format: number, frames: number[][], dataSize?: number) => {
    const channels = frames[0]!.length;
    const bytes = new ArrayBuffer(44 + (frames.length * channels * bits) / 8);
    const view = new DataView(bytes);
    [..."RIFF"].forEach((c, i) => view.setUint8(i, c.charCodeAt(0)));
    [..."WAVEfmt "].forEach((c, i) => view.setUint8(8 + i, c.charCodeAt(0)));
    view.setUint32(16, 16, true);
    view.setUint16(20, format, true);
    view.setUint16(22, channels, true);
    view.setUint32(24, RATE, true);
    view.setUint16(34, bits, true);
    [..."data"].forEach((c, i) => view.setUint8(36 + i, c.charCodeAt(0)));
    view.setUint32(40, dataSize ?? bytes.byteLength - 44, true);
    frames.flat().forEach((x, i) => {
      const at = 44 + (i * bits) / 8;
      if (bits === 16) view.setInt16(at, x, true);
      else if (format === 3) view.setFloat32(at, x, true);
      else { view.setUint8(at, 0); view.setInt16(at + 1, x, true); } // 24-bit: a 16-bit value and an empty low byte
    });
    return bytes;
  };

  it("uses the samples of a 16-bit file where they are", () => {
    const bytes = file(16, 1, [[1, -2], [32_767, -32_768]]);
    const wav = readWav(bytes)!;
    expect(wav).toMatchObject({ sampleRate: RATE, channels: 2 });
    expect([...wav.samples]).toEqual([1, -2, 32_767, -32_768]);
    expect(wav.samples.buffer).toBe(bytes);
  });

  it("converts 24-bit and float files", () => {
    expect([...readWav(file(24, 1, [[100, -100], [16_000, -32_768]]))!.samples]).toEqual([100, -100, 16_000, -32_768]);
    expect([...readWav(file(32, 3, [[0.5], [-1], [1.5]]))!.samples]).toEqual([16_384, -32_768, 32_767]);
    const long = Array.from({ length: 70_000 }, (_, n) => [-(n % 30_000)]); // more than is converted at a time
    expect([...readWav(file(24, 1, long))!.samples]).toEqual(long.flat().map((x) => x + 0));
  });

  it("reads to the end of a file that does not say how long it is, or says too much", () => {
    for (const size of [0, 0xffffffff]) expect(readWav(file(16, 1, [[1], [2], [3]], size))!.samples.length).toBe(3);
  });

  it("is undefined for anything else", () => {
    expect(readWav(new TextEncoder().encode("ID3 this is an MP3 or something").buffer)).toBeUndefined();
    expect(readWav(new ArrayBuffer(3))).toBeUndefined();
  });

  it("reads back what the recorder and this module write", async () => {
    const { samples } = toPcm([Float32Array.from([0, 0.5, -1])], 8000);
    expect([...samples]).toEqual([0, 16_384, -32_768]);
    const { audio } = retakeFiles(new RetakeWorkflow(3 / 8000, []), { sampleRate: 8000, channels: 1, samples }, undefined, "x");
    expect(readWav(await audio.arrayBuffer())).toEqual({ sampleRate: 8000, channels: 1, samples });
  });
});

describe("words for a take nobody transcribed", () => {
  const passage = [w("Read", 12, 12.5), w("this", 12.5, 13), w("again.", 13.5, 14)];

  it("finds the voice between the quiet at either end", () => {
    // 3 s: hiss, then a voice from 0.8 to 2.3 s with a pause in it.
    const take = pcm(3000, (n) => (n >= 800 && n < 2300 && !(n >= 1400 && n < 1600) ? 8000 : 60) * (n % 2 ? 1 : -1));
    expect(voiceSpan(take)).toEqual({ start: 0.8, end: 2.3 });
    expect(voiceSpan(pcm(1005, () => 0)), "digital silence: all of it").toEqual({ start: 0, end: 1.005 });
    expect(voiceSpan(pcm(1005, () => 100)), "even noise: all of it").toEqual({ start: 0, end: 1.005 });
  });

  it("gives them the passage's words, spread over it at the passage's own pace", () => {
    expect(wordsForTake(passage, { start: 0.5, end: 1.5 })).toEqual([w("Read", 0.5, 0.75), w("this", 0.75, 1), w("again.", 1.25, 1.5)]);
    expect(wordsForTake([], { start: 0, end: 1 })).toEqual([]);
    expect(wordsForTake([w("um", 3, 3)], { start: 0.5, end: 1 }), "a word without a length").toEqual([w("um", 0.5, 0.5)]);
  });
});
