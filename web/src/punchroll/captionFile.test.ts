import { describe, expect, it } from "vitest";
import type { Word } from "../api/types";
import { captionFile } from "./captionFile";
import { syncReplacementCaptions, type CaptionReplacement } from "./captionSync";

const w = (text: string, start: number, end: number): Word => ({ text, start, end, speaker: "spk_0" });
const words = [w("We", 0.5, 0.7), w("ship", 0.8, 1.2), w("on", 1.3, 1.5), w("Friday.", 1.6, 2), w("Never", 3, 3.4), w("on", 3.5, 3.7), w("Monday.", 3.8, 4.4)];
const replacements: CaptionReplacement[] = [
  { id: "r1", original: { start: 0.8, end: 1.6 }, trim: { start: 1, end: 2.8 }, status: "ready",
    takeWords: [{ text: "deploy", start: 1, end: 1.6 }, { text: "everything", start: 1.7, end: 2.3 }, { text: "on", start: 2.4, end: 2.6 }] },
  { id: "r2", original: { start: 3.5, end: 4.4 }, trim: { start: 0, end: 0.5 }, status: "ready", takeWords: [{ text: "Sunday.", start: 0, end: 0.5 }] },
];

describe("captionFile", () => {
  it("times the captions on the edited audio: two replacements and a pause", async () => {
    const file = captionFile(syncReplacementCaptions(words, replacements, { inserts: [{ at: 3, duration: 0.5 }] }), "My episode.wav")!;
    expect([file.name, file.type]).toEqual(["My episode.srt", "application/x-subrip"]);
    // A replaced word does not start a cue of its own.
    expect(await file.text()).toBe([
      "1", "00:00:00,500 --> 00:00:03,000", "We deploy everything on Friday.", "",
      "2", "00:00:04,500 --> 00:00:05,500", "Never Sunday.", "",
    ].join("\n"));
  });
  it("is not made while a take's words are missing, failed or from another version, nor when no words are left", () => {
    const [first, second] = replacements as [CaptionReplacement, CaptionReplacement];
    for (const status of ["pending", "failed"] as const) {
      expect(captionFile(syncReplacementCaptions(words, [first, { ...second, status }]), "a.wav")).toBeUndefined();
    }
    expect(captionFile(syncReplacementCaptions(words, [first, { ...second, revision: 1 }], { currentRevision: 2 }), "a.wav")).toBeUndefined();
    expect(captionFile(syncReplacementCaptions(words, [{ ...second, original: { start: 0, end: 5 }, takeWords: [] }]), "a.wav")).toBeUndefined();
  });
});
