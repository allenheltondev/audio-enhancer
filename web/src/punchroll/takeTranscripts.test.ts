import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient, Cut, ProofreadStatus, Track, TranscriptStatus, Word } from "../api/types";
import sampleTranscript from "../mock/sample-transcript.json";
import { cutsFromDeleted, deletedFromCuts, toEditedTime } from "../transcript/cuts";
import { syncReplacementCaptions } from "./captionSync";
import { POLL_MS, captionReplacements, createTakeTranscripts, type AcceptedTake } from "./takeTranscripts";

const w = (text: string, start: number, end: number): Word => ({ text, start, end });
const words = [w("We", 0, 0.4), w("ship", 1, 1.5), w("Friday.", 2, 2.6)];
const recording = (trackId: string, transcriptStatus: TranscriptStatus, proofreadStatus: ProofreadStatus = "NONE"): Track => ({
  trackId, filename: `${trackId}.wav`, status: "ENHANCING", createdAt: "2026-01-01T00:00:00Z", contentType: "audio/wav",
  transcriptStatus, proofreadStatus, cuts: [], inserts: [], corrections: 0, transcriptRevision: 1,
});
/** An answer that comes when the test says so. */
function answer<T>() {
  let give!: (value: T) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<T>((resolve, reject) => { give = resolve; fail = reject; });
  return { promise, give, fail };
}
const api = {
  getTrack: vi.fn<ApiClient["getTrack"]>(),
  transcribe: vi.fn<ApiClient["transcribe"]>(),
  getTranscript: vi.fn<ApiClient["getTranscript"]>(),
};
const settle = () => vi.advanceTimersByTimeAsync(0);
const poll = () => vi.advanceTimersByTimeAsync(POLL_MS);

beforeEach(() => { vi.useFakeTimers(); vi.resetAllMocks(); });
afterEach(() => { vi.useRealTimers(); });

describe("transcribing an accepted take", () => {
  it("waits for the transcription its upload started and for proofreading, then has the words", async () => {
    api.getTrack.mockResolvedValueOnce(recording("take", "TRANSCRIBING")).mockResolvedValueOnce(recording("take", "READY", "RUNNING"))
      .mockResolvedValue(recording("take", "READY", "DONE"));
    api.getTranscript.mockResolvedValue({ words: [w("deploy", 0, 0.5)] });
    const store = createTakeTranscripts(api);
    const changed = vi.fn();
    store.subscribe(changed);

    store.follow(["take"]);
    expect(store.snapshot().get("take")).toEqual({ status: "pending", words: [] });
    await settle();
    await poll(); // transcribed, being proofread
    expect(store.snapshot().get("take")!.status).toBe("pending");
    await poll();
    expect(store.snapshot().get("take")).toEqual({ status: "ready", words: [w("deploy", 0, 0.5)] });
    expect(changed).toHaveBeenCalledTimes(2);

    await poll(); // done: nothing more is asked
    expect(api.getTrack).toHaveBeenCalledTimes(3);
    expect(api.getTranscript).toHaveBeenCalledTimes(1);
    expect(api.transcribe).not.toHaveBeenCalled();
  });
  it("has the words as transcribed when proofreading fails", async () => {
    api.getTrack.mockResolvedValue(recording("take", "READY", "FAILED"));
    api.getTranscript.mockResolvedValue({ words: [w("deploy", 0, 0.5)] });
    const store = createTakeTranscripts(api);
    store.follow(["take"]);
    await settle();
    expect(store.snapshot().get("take")!.status).toBe("ready");
  });
  it("starts one that never started", async () => {
    api.getTrack.mockResolvedValueOnce(recording("take", "NONE")).mockResolvedValue(recording("take", "READY"));
    api.transcribe.mockResolvedValue(recording("take", "TRANSCRIBING"));
    api.getTranscript.mockResolvedValue({ words: [] });
    const store = createTakeTranscripts(api);
    store.follow(["take"]);
    await settle();
    await poll();
    expect(api.transcribe).toHaveBeenCalledExactlyOnceWith("take");
    expect(store.snapshot().get("take")!.status).toBe("ready");
  });
  it("leaves the ones it is already working on alone, and stops asking about the ones that are gone", async () => {
    api.getTrack.mockImplementation(async (trackId) => recording(trackId, "TRANSCRIBING"));
    const store = createTakeTranscripts(api);
    store.follow(["a", "b"]);
    await settle();
    store.follow(["b", "a"]);
    await settle();
    expect(api.getTrack).toHaveBeenCalledTimes(2);

    store.follow(["b"]);
    expect([...store.snapshot().keys()]).toEqual(["b"]);
    await poll();
    expect(api.getTrack.mock.calls.slice(2)).toEqual([["b"]]);
    store.follow([]);
    await poll();
    expect(api.getTrack).toHaveBeenCalledTimes(3);
  });
});

describe("a failed transcription", () => {
  it("stays failed until it is retried, which starts it again once", async () => {
    api.getTrack.mockResolvedValue(recording("take", "FAILED"));
    const store = createTakeTranscripts(api);
    store.follow(["take"]);
    await settle();
    expect(store.snapshot().get("take")).toEqual({ status: "failed", words: [] });
    await poll();
    expect(api.transcribe).not.toHaveBeenCalled();

    api.transcribe.mockResolvedValue(recording("take", "TRANSCRIBING"));
    store.retry("take");
    store.retry("take"); // a double click
    expect(store.snapshot().get("take")!.status).toBe("pending");
    await settle();
    expect(api.transcribe).toHaveBeenCalledExactlyOnceWith("take");
    api.getTrack.mockResolvedValue(recording("take", "READY"));
    api.getTranscript.mockResolvedValue({ words: [w("deploy", 0, 0.5)] });
    await poll();
    expect(store.snapshot().get("take")).toEqual({ status: "ready", words: [w("deploy", 0, 0.5)] });

    // Only a failed one is retried: not one that has its words, nor one nobody asked for.
    store.retry("take");
    store.retry("other");
    expect([...store.snapshot()]).toEqual([["take", { status: "ready", words: [w("deploy", 0, 0.5)] }]]);
  });
  it("says why when the request failed, and retrying that does not transcribe twice", async () => {
    api.getTrack.mockResolvedValueOnce(recording("take", "TRANSCRIBING")).mockRejectedValueOnce(new Error("Failed to fetch"));
    const store = createTakeTranscripts(api);
    store.follow(["take"]);
    await settle();
    await poll();
    expect(store.snapshot().get("take")).toEqual({ status: "failed", words: [], error: "Failed to fetch" });

    api.getTrack.mockResolvedValue(recording("take", "READY")); // it went on without us
    api.getTranscript.mockResolvedValue({ words: [w("deploy", 0, 0.5)] });
    store.retry("take");
    await settle();
    expect(store.snapshot().get("take")!.status).toBe("ready");
    expect(api.transcribe).not.toHaveBeenCalled();
  });
});

describe("answers that come late", () => {
  const passage = { id: "r1", original: { start: 1, end: 2 }, trim: { start: 0, end: 1.5 } };
  const first: AcceptedTake = { ...passage, trackId: "first" };
  const second: AcceptedTake = { ...passage, trackId: "second" };
  const texts = (takes: AcceptedTake[], store: ReturnType<typeof createTakeTranscripts>) => {
    const sync = syncReplacementCaptions(words, captionReplacements(takes, store.snapshot()));
    return [sync.status, sync.words.map((word) => word.text).join(" ")];
  };

  it("are not used for a passage that was recorded again meanwhile", async () => {
    const answers = { first: answer<{ words: Word[] }>(), second: answer<{ words: Word[] }>() };
    api.getTrack.mockImplementation(async (trackId) => recording(trackId, "READY"));
    api.getTranscript.mockImplementation((track) => answers[track.trackId as keyof typeof answers].promise);
    const store = createTakeTranscripts(api);
    store.follow(["first"]);
    await settle();
    store.follow(["second"]);
    await settle();

    answers.first.give({ words: [w("old", 0, 0.5)] });
    await settle();
    expect(texts([second], store)).toEqual(["pending", "We ship Friday."]);
    answers.second.give({ words: [w("new", 0, 0.5)] });
    await settle();
    expect(texts([second], store)).toEqual(["ready", "We new Friday."]);
  });
  it("cannot show the words of the take before, even before the new one is asked for", async () => {
    api.getTrack.mockResolvedValue(recording("first", "READY"));
    api.getTranscript.mockResolvedValue({ words: [w("old", 0, 0.5)] });
    const store = createTakeTranscripts(api);
    store.follow(["first"]);
    await settle();
    expect(texts([first], store)).toEqual(["ready", "We old Friday."]);
    expect(texts([second], store)).toEqual(["pending", "We ship Friday."]);
  });
  it("are dropped when the take was reverted and accepted again since, failures too", async () => {
    const asked = [answer<{ words: Word[] }>(), answer<{ words: Word[] }>(), answer<{ words: Word[] }>()];
    let n = 0;
    api.getTrack.mockResolvedValue(recording("first", "READY"));
    api.getTranscript.mockImplementation(() => asked[n++]!.promise);
    const store = createTakeTranscripts(api);
    for (const _ of asked) {
      store.follow([]);
      store.follow(["first"]);
      await settle();
    }
    asked[0]!.give({ words: [w("old", 0, 0.5)] });
    asked[1]!.fail(new Error("Expired"));
    await settle();
    expect(texts([first], store)).toEqual(["pending", "We ship Friday."]);
    asked[2]!.give({ words: [w("new", 0, 0.5)] });
    await settle();
    expect(texts([first], store)).toEqual(["ready", "We new Friday."]);
  });
});

describe("captions with the editor's cuts", () => {
  const sample = sampleTranscript.words as Word[];

  it("leave the same words out, at the same times, as the export does", () => {
    // "uh," and "um," deleted, a stretch of a pause and the middle of a word cut on the timeline.
    const deleted = new Set(sample.flatMap(({ text }, i) => (["uh,", "um,"].includes(text) ? [i] : [])));
    const cuts = [...cutsFromDeleted(sample, deleted), { start: 11.5, end: 12.8 }, { start: 16.5, end: 16.8 }].sort((a, b) => a.start - b.start);
    const inserts = [{ at: 18.291, duration: 0.5 }];
    const sync = syncReplacementCaptions(sample, captionReplacements([], new Map(), cuts), { inserts });
    expect(sync.words.map(({ text, start, end }) => [text, start.toFixed(3), end.toFixed(3)])).toEqual(sample.filter((_, i) => !deletedFromCuts(sample, cuts).has(i))
      .map(({ text, start, end }) => [text, toEditedTime(cuts, start, inserts).toFixed(3), toEditedTime(cuts, end, inserts).toFixed(3)]));
  });
  it("do not cut again what a take replaced", () => {
    const take: AcceptedTake = { id: "r1", trackId: "t", original: { start: 1, end: 2 }, trim: { start: 0, end: 1 } };
    const spans = (cuts: Cut[]) => captionReplacements([take], new Map(), cuts).slice(1).map((r) => [r.original.start, r.original.end]);
    expect(spans([{ start: 0.2, end: 0.6 }, { start: 1.1, end: 1.4 }, { start: 1.8, end: 2.5 }])).toEqual([[0.2, 0.6], [2, 2.5]]);
    expect(spans([{ start: 0.5, end: 3 }])).toEqual([[0.5, 1], [2, 3]]);
  });
});
