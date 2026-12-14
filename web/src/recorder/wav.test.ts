import { describe, expect, it } from "vitest";
import { meterPosition, peakOf, recordingName, slugify, toPcm16, wavFile, wavHeader } from "./wav";

describe("toPcm16", () => {
  it("scales to 16 bits and clips at full scale", () => {
    expect([...toPcm16(Float32Array.from([0, 0.5, -0.5, 1, -1, 2, -2]))]).toEqual([0, 16384, -16384, 32767, -32768, 32767, -32768]);
  });
});

describe("level", () => {
  it("finds the peak and places it on a 60 dB meter", () => {
    expect(peakOf(Float32Array.from([0.1, -0.7, 0.3]))).toBeCloseTo(0.7);
    expect(meterPosition(1)).toBe(1);
    expect(meterPosition(0.001)).toBeCloseTo(0);
    expect(meterPosition(0.0316)).toBeCloseTo(0.5, 2); // -30 dBFS is halfway
    expect(meterPosition(0)).toBe(0);
    expect(meterPosition(4)).toBe(1);
  });
});

describe("wav", () => {
  it("writes a 44-byte PCM header that matches the data", () => {
    const view = new DataView(wavHeader(48000, 96000));
    const text = (at: number) => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
    expect([text(0), text(8), text(12), text(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
    expect(view.getUint32(4, true)).toBe(36 + 96000);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(48000);
    expect(view.getUint32(28, true)).toBe(96000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(96000);
  });

  it("joins the parts in order behind the header", async () => {
    const a = Int16Array.from([1, 2, 3]).buffer;
    const b = Int16Array.from([4, 5]).buffer;
    const file = wavFile([a, b], 44100, "take.wav");
    expect(file.name).toBe("take.wav");
    expect(file.type).toBe("audio/wav");
    expect(file.size).toBe(44 + 10);
    const bytes = await file.arrayBuffer();
    expect(new DataView(bytes).getUint32(40, true)).toBe(10);
    expect([...new Int16Array(bytes.slice(44))]).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("recordingName", () => {
  it("is named after the post, or the time it was made", () => {
    expect(slugify("How to make a Home Recording sound like a studio!")).toBe("how-to-make-a-home-recording-sound-like-a-studio");
    expect(recordingName("Serverless cost traps", new Date(2026, 11, 14, 9, 5))).toBe("serverless-cost-traps.wav");
    expect(recordingName(undefined, new Date(2026, 11, 14, 9, 5))).toBe("Recording 2026-12-14 0905.wav");
    expect(recordingName("???", new Date(2026, 0, 2, 13, 40))).toBe("Recording 2026-01-02 1340.wav");
  });
});
