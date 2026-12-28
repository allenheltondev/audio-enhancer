// The generated WAV and captions, read back without the code that wrote them and checked against
// times worked out by hand.
import { describe, expect, it, vi } from "vitest";
import { readSrtFile, readWavFile, wavOf } from "./fixtures";
import { estimateWords, openSound, retakeFiles, type Decode, type Sound } from "./retakeFiles";
import { RetakeWorkflow } from "./retakeWorkflow";

const w = (text: string, start: number, end: number) => ({ text, start, end });
const WORDS = [w("Welcome", 0.5, 1.2), w("back.", 1.25, 2), w("The", 4, 4.5), w("trick", 4.5, 5.25), w("is.", 5.25, 6), w("What", 6.5, 7), w("is", 7.1, 7.4), w("it?", 7.5, 8)];
const TAKE_WORDS = [w("It", 0.6, 1), w("is", 1.1, 1.6), w("the", 1.7, 2.2), w("room.", 2.4, 3.1)];
const noDecoder: Decode = () => Promise.reject(new Error("A WAV at the right sample rate is read directly."));

/** Ten seconds with 4 to 6 s replaced by 0.5 to 3.25 s of a four-second take. */
function retake() {
  const workflow = new RetakeWorkflow(10, WORDS);
  workflow.select(4, 6);
  workflow.addTake({ id: "a", durationSeconds: 4, words: TAKE_WORDS });
  workflow.trimTake("a", 0.5, 3.25);
  workflow.commit("a");
  return workflow;
}
// At 1000 Hz a frame is a millisecond. Each sample says where it is from: n + 1 is frame n of the
// original, -(n + 1) frame n of the take.
const original = () => wavOf(10_000, (i) => i + 1);
const take = async () => new Map([["a", await wavOf(4000, (i) => -(i + 1))]]);

describe("retakeFiles", () => {
  it("writes a WAV and captions that agree with times worked out by hand", async () => {
    const files = await retakeFiles(retake(), await original(), await take(), noDecoder);

    // 10 s, less the 2 s passage, plus 2.75 s kept of the take: 10.75 s. So the take plays from 4 to
    // 6.75 s, and what followed the passage at 6 s follows it at 6.75 s.
    const audio = await readWavFile(files.audio);
    expect(audio).toMatchObject({ channels: 1, rate: 1000, seconds: 10.75 });
    const expected = (ms: number) => (ms < 4000 ? ms + 1 : ms < 6750 ? -(500 + ms - 4000 + 1) : 6000 + (ms - 6750) + 1);
    const fades = (ms: number) => [4000, 6750].some((join) => ms >= join - 5 && ms < join + 5);
    expect(audio.samples.flatMap((sample, ms) => (fades(ms) || sample === expected(ms) ? [] : [`${ms} ms: ${sample}`]))).toEqual([]);
    // No click: the audio is close to silent on both sides of a join.
    const level = (ms: number) => audio.samples[ms]! / expected(ms);
    for (const join of [4000, 6750]) expect(Math.max(level(join - 1), level(join))).toBeLessThan(0.2);

    // The take's first word starts 0.1 s into what is kept of it: 4.1 s. Its last ends at 4 + (3.1 - 0.5).
    expect(await readSrtFile(files.captions)).toEqual([
      [0.5, 2, "Welcome back."],
      [4.1, 6.6, "It is the room."],
      [7.25, 8.75, "What is it?"], // 6.5 to 8, three quarters of a second later
    ]);
    expect(retake().exportPlan("wav").durationSeconds).toBe(audio.seconds);
  });

  it("gives back every sample and caption of the original once reverted", async () => {
    const workflow = retake();
    workflow.revert();
    const files = await retakeFiles(workflow, await original(), await take(), noDecoder);
    const audio = await readWavFile(files.audio);
    expect(audio.seconds).toBe(10);
    expect(audio.samples).toEqual(Array.from({ length: 10_000 }, (_, i) => i + 1));
    expect(await readSrtFile(files.captions)).toEqual([[0.5, 2, "Welcome back."], [4, 6, "The trick is."], [6.5, 8, "What is it?"]]);
  });

  it("plays a mono take on both sides of a stereo recording, decoded at the recording's sample rate", async () => {
    const halved = vi.fn<Decode>(async (_file, sampleRate) => ({ sampleRate, channels: [new Float32Array(4000).fill(0.25)] }));
    const recorded = await wavOf(8000, () => 0, { rate: 2000 });
    const files = await retakeFiles(retake(), await wavOf(10_000, () => 100, { channels: 2 }), new Map([["a", recorded]]), halved);
    expect(halved.mock.calls).toEqual([[recorded, 1000]]);
    const audio = await readWavFile(files.audio);
    expect(audio).toMatchObject({ channels: 2, rate: 1000, seconds: 10.75 });
    const at = (ms: number) => audio.samples.slice(2 * ms, 2 * ms + 2);
    expect([at(3000), at(5000), at(8000)]).toEqual([[100, -100], [8192, 8192], [100, -100]]);
  });

  it("replaces a passage at either end without fading the ends of the recording", async () => {
    const workflow = retake();
    workflow.select(0, 2);
    const start = await readWavFile((await retakeFiles(workflow, await original(), await take(), noDecoder)).audio);
    expect([start.samples[0], start.samples[2760], start.samples.length]).toEqual([-501, 2011, 10_750]);
    workflow.select(8, 10);
    const end = await readWavFile((await retakeFiles(workflow, await original(), await take(), noDecoder)).audio);
    expect([end.samples[7990], end.samples.at(-1), end.samples.length]).toEqual([7991, -3250, 10_750]);
  });

  it("says so when the audio of the take in use is gone", async () => {
    await expect(retakeFiles(retake(), await original(), new Map(), noDecoder)).rejects.toThrow("missing");
  });
});

describe("openSound", () => {
  const bytes = (...values: number[]) => new Uint8Array([...values, ...new Array<number>(40).fill(0)]).buffer;
  it("keeps the file's own sample rate, whatever the format", async () => {
    const decode = vi.fn<Decode>(async (_file, sampleRate) => ({ sampleRate, channels: [new Float32Array(1)] }));
    const rate = async (file: ArrayBuffer) => (await openSound(file, decode)).sampleRate;
    expect(await rate(await wavOf(10, () => 0, { rate: 44100 }))).toBe(44100);
    expect(decode).not.toHaveBeenCalled();
    expect(await rate(bytes(0xff, 0xf3, 0x40, 0xc0))).toBe(22050); // an MPEG-2 Layer III frame
    expect(await rate(bytes(...[..."ID3"].map((c) => c.charCodeAt(0)), 4, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0xc4))).toBe(44100); // MPEG-1, after a tag
    const flac = [..."fLaC"].map((c) => c.charCodeAt(0)).concat(0x80, 0, 0, 34, 16, 0, 16, 0, 0, 0, 0, 0, 0, 0, 0x17, 0x70, 0x01);
    expect(await rate(bytes(...flac))).toBe(96000);
    expect(await rate(bytes(..."\0\0\0\x20ftypM4A ".split("").map((c) => c.charCodeAt(0))))).toBe(48000);
  });
});

describe("estimateWords", () => {
  const sound = (...parts: [seconds: number, level: number][]): Sound =>
    ({ sampleRate: 1000, channels: [Float32Array.from(parts.flatMap(([seconds, level]) => new Array<number>(seconds * 1000).fill(level)))] });

  it("spreads the text over the voice, not the silence around it, by the length of each word", () => {
    // The voice is from 1 to 3 s. "It is" is 3 + 3 units, "gear." 6: a unit is a sixth of a second.
    expect(estimateWords(" It is\n gear. ", sound([1, 0.01], [2, 0.5], [0.5, 0.01]), "spk_0")).toEqual([
      { text: "It", start: 1, end: 1.5, speaker: "spk_0" }, { text: "is", start: 1.5, end: 2, speaker: "spk_0" }, { text: "gear.", start: 2, end: 3, speaker: "spk_0" },
    ]);
  });
  it("uses the whole of a silent take, and gives no words for no text", () => {
    expect(estimateWords("one", sound([1, 0]))).toEqual([{ text: "one", start: 0, end: 1 }]);
    expect(estimateWords("  ", sound([1, 0.5]))).toEqual([]);
  });
});
