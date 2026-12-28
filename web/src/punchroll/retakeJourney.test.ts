// The whole retake journey on what the page runs (RetakeSession), in a browser that is all mock: a
// microphone that can be blocked and a store that outlives a reload. The exported files are read back
// from their bytes and checked against times worked out by hand from the recording and takes below.
// scripts/retake-journey.mjs takes the same journey through the page itself, in a real browser.
import { describe, expect, it } from "vitest";
import { RETAKE_RATE } from "./retakeAudio";
import { RetakeSession, type RetakeStore, type StoredRetake } from "./retakeSession";

/** Audio made of [level, seconds] stretches. */
const audio = (...parts: [number, number][]) => {
  const samples = new Int16Array(Math.round(parts.reduce((n, [, seconds]) => n + seconds, 0) * RETAKE_RATE));
  let at = 0;
  for (const [level, seconds] of parts) samples.fill(level, Math.round(at * RETAKE_RATE), Math.round((at += seconds) * RETAKE_RATE));
  return samples;
};

// Twelve seconds in which each word is a level of its own, so it can be found again in a file. The
// passage to retake is "Two three.", 3 to 4.75 s (1.75 s).
const WORDS = [
  { text: "One.", start: 1, end: 1.75 }, { text: "Two", start: 3, end: 3.75 }, { text: "three.", start: 4, end: 4.75 },
  { text: "Four.", start: 6, end: 6.75 }, { text: "Five.", start: 9.25, end: 10 },
];
const RECORDING = audio([0, 1], [1000, 0.75], [0, 1.25], [2000, 0.75], [0, 0.25], [3000, 0.75], [0, 1.25], [4000, 0.75], [0, 2.5], [5000, 0.75], [0, 2]);
const ORIGINAL = {
  seconds: 12,
  sounds: [[1000, 1, 1.75], [2000, 3, 3.75], [3000, 4, 4.75], [4000, 6, 6.75], [5000, 9.25, 10]],
  captions: [["One.", 1, 1.75], ["Two three.", 3, 4.75], ["Four.", 6, 6.75], ["Five.", 9.25, 10]],
};
/** Spoken from 0.5 to 1.7 s of 2.1. */
const FIRST = { samples: audio([0, 0.5], [7000, 1.2], [0, 0.4]), text: "Two, three." };
/** A different reading: spoken from 1 to 3.8 s of 4.25. */
const SECOND = { samples: audio([0, 1], [-9000, 2.8], [0, 0.45]), text: "Two, then three." };

/** What stays between page loads (the store copies, as IndexedDB does) and what the user can change: the microphone's permission. */
function mockBrowser() {
  const disk = new Map<string, StoredRetake>();
  const browser = {
    microphone: "allowed" as "allowed" | "blocked",
    diskFull: false,
    /** The takes whose audio was written to the store, in order. */
    written: [] as string[],
    store: {
      load: async (id) => structuredClone(disk.get(id)),
      save: async (id, workflow, added) => {
        if (browser.diskFull) return false;
        browser.written.push(...added.keys());
        disk.set(id, structuredClone({ workflow, audio: new Map([...(disk.get(id)?.audio ?? []), ...added]) }));
        return true;
      },
      remove: async (id) => { disk.delete(id); },
    } satisfies RetakeStore,
    /** Loads the page: nothing but the store carries over from before. */
    load: (words = WORDS, recording = RECORDING, id = "t-1") => RetakeSession.open(id, recording, words, browser.store),
    /** Presses record, reads the text and finishes, as far as the microphone allows. */
    record: (session: RetakeSession, take: typeof FIRST) =>
      browser.microphone === "blocked" ? session.permissionDenied("The microphone is blocked.") : session.addTake(take.samples, take.text),
  };
  return browser;
}

/** A WAV file from its bytes: how long it is, and where in it there is sound, as [level, start, end]. */
async function readWav(file: File) {
  const bytes = await file.arrayBuffer();
  const view = new DataView(bytes);
  const ascii = (at: number) => String.fromCharCode(...new Uint8Array(bytes, at, 4));
  expect([ascii(0), ascii(8), ascii(12), ascii(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
  const [format, channels, rate, bits] = [view.getUint16(20, true), view.getUint16(22, true), view.getUint32(24, true), view.getUint16(34, true)];
  expect({ format, channels, rate, bits }).toEqual({ format: 1, channels: 1, rate: 48000, bits: 16 });
  expect([view.getUint32(4, true), view.getUint32(40, true)]).toEqual([bytes.byteLength - 8, bytes.byteLength - 44]);
  const frames = (bytes.byteLength - 44) / 2;
  const sounds: number[][] = [];
  for (let i = 0, level = 0; i <= frames; i++) {
    const next = i < frames ? view.getInt16(44 + i * 2, true) : 0;
    if (next === level) continue;
    if (level !== 0) sounds.at(-1)!.push(i / rate);
    if (next !== 0) sounds.push([next, i / rate]);
    level = next;
  }
  return { seconds: frames / rate, sounds };
}

/** The cues of an .srt, as [text, start, end]. */
async function readSrt(file: File | undefined) {
  const cue = /^\d+\n(\d+):(\d+):(\d+),(\d+) --> (\d+):(\d+):(\d+),(\d+)\n(.+)$/gm;
  return [...(await file!.text()).matchAll(cue)].map((m) => {
    const time = (n: number) => Number(m[n]) * 3600 + Number(m[n + 1]) * 60 + Number(m[n + 2]) + Number(m[n + 3]) / 1000;
    return [m[9], time(1), time(5)];
  });
}

async function exported(session: RetakeSession) {
  const { wav, captions } = session.exportFiles("narration");
  expect([wav.name, captions?.name]).toEqual(["narration.wav", "narration.srt"]);
  return { ...(await readWav(wav)), captions: await readSrt(captions) };
}

describe("the retake journey", () => {
  it("records two takes, trims, compares, commits, reloads, exports and reverts, through a blocked microphone", async () => {
    const browser = mockBrowser();
    let page = await browser.load();
    const reload = async () => { expect(await page.saved()).toBe(true); page = await browser.load(); };
    expect(page.select(3, 4.75).ok).toBe(true);

    // Blocked at first: the page says so, and works again once it is allowed.
    browser.microphone = "blocked";
    browser.record(page, FIRST);
    expect(page.snapshot()).toMatchObject({ takes: [], problem: { kind: "permission-denied", message: "The microphone is blocked." }, selection: { start: 3, end: 4.75 } });
    browser.microphone = "allowed";
    expect(browser.record(page, FIRST).ok).toBe(true);
    expect(browser.record(page, SECOND).ok).toBe(true);
    expect(page.snapshot()).toMatchObject({ problem: null, takes: [{ id: "take-1", durationSeconds: 2.1 }, { id: "take-2", durationSeconds: 4.25 }] });

    // Trim: 1.5 s of the first take, 3.25 s of the second.
    expect(page.trimTake("take-1", 0.35, 1.85).ok).toBe(true);
    expect(page.trimTake("take-2", 0.75, 4).ok).toBe(true);
    expect(page.compare("take-1")).toEqual({ originalDurationSeconds: 1.75, takeDurationSeconds: 1.5, deltaSeconds: -0.25 });
    expect(page.compare("take-2")).toEqual({ originalDurationSeconds: 1.75, takeDurationSeconds: 3.25, deltaSeconds: 1.5 });
    expect([page.passageAudio().length, page.takeAudio("take-1").length, page.takeAudio("take-2").length].map((n) => n / RETAKE_RATE)).toEqual([1.75, 1.5, 3.25]);
    expect(await exported(page)).toEqual(ORIGINAL); // nothing is committed yet

    // Commit the second: 1.5 s longer than the passage, so "Four." and "Five." are 1.5 s later. The take
    // starts at 3 s with a quarter second of silence.
    expect(page.commit("take-2").ok).toBe(true);
    const withSecond = {
      seconds: 13.5,
      sounds: [[1000, 1, 1.75], [-9000, 3.25, 6.05], [4000, 7.5, 8.25], [5000, 10.75, 11.5]],
      captions: [["One.", 1, 1.75], ["Two, then three.", 3.25, 6.05], ["Four.", 7.5, 8.25], ["Five.", 10.75, 11.5]],
    };
    const before = page.snapshot();
    await reload();
    expect(page.snapshot()).toEqual(before);
    expect(await exported(page)).toEqual(withSecond);

    // Blocked again after the reload: the takes and the commit are still there, and so is the export.
    browser.microphone = "blocked";
    browser.record(page, FIRST);
    expect(page.snapshot()).toEqual({ ...before, problem: { kind: "permission-denied", message: "The microphone is blocked." } });
    expect(await exported(page)).toEqual(withSecond);

    // The first take instead: a quarter second shorter than the passage, and 0.15 s in before it speaks.
    expect(page.commit("take-1").ok).toBe(true);
    expect(await exported(page)).toEqual({
      seconds: 11.75,
      sounds: [[1000, 1, 1.75], [7000, 3.15, 4.35], [4000, 5.75, 6.5], [5000, 9, 9.75]],
      captions: [["One.", 1, 1.75], ["Two, three.", 3.15, 4.35], ["Four.", 5.75, 6.5], ["Five.", 9, 9.75]],
    });

    // Revert: the original, to the sample, and the takes are kept for another try.
    expect(page.revert().ok).toBe(true);
    await reload();
    expect(await exported(page)).toEqual(ORIGINAL);
    expect(new Int16Array((await page.exportFiles("narration").wav.arrayBuffer()).slice(44))).toEqual(RECORDING);
    expect(page.snapshot()).toMatchObject({ committedTakeId: null, takes: [{ trim: { start: 0.35, end: 1.85 } }, { trim: { start: 0.75, end: 4 } }] });
    expect(browser.written).toEqual(["take-1", "take-2"]); // the audio once each, whatever changed around it
  });
});

describe("saving", () => {
  it("says when takes will not survive a reload, and saves them once it can", async () => {
    const browser = mockBrowser();
    let page = await browser.load();
    page.select(3, 4.75);
    browser.diskFull = true;
    browser.record(page, FIRST);
    expect(await page.saved()).toBe(false);
    expect(page.snapshot().takes).toHaveLength(1);
    browser.diskFull = false;
    page.commit("take-1"); // the next change brings the take's audio along
    expect(await page.saved()).toBe(true);
    const before = page.exportFiles("narration").wav;
    page = await browser.load();
    expect(page.unreadable).toBe(false);
    expect(await page.exportFiles("narration").wav.arrayBuffer()).toEqual(await before.arrayBuffer());
  });

  it("starts over without the old takes coming back, even right after a change", async () => {
    const browser = mockBrowser();
    let page = await browser.load();
    page.select(3, 4.75);
    browser.record(page, FIRST);
    page.startOver();
    page.select(6, 6.75);
    browser.record(page, SECOND);
    await page.saved();
    page = await browser.load();
    expect(page.snapshot()).toMatchObject({ selection: { start: 6, end: 6.75 }, takes: [{ id: "take-1", durationSeconds: 4.25 }] });
    expect(page.takeAudio("take-1")).toEqual(SECOND.samples);
    page.startOver();
    await page.saved();
    expect((await browser.load()).snapshot()).toMatchObject({ selection: null, takes: [] });
  });

  it("carries on with the transcript as it is now, and the speaker of the passage", async () => {
    const browser = mockBrowser();
    const page = await browser.load(WORDS.map((word) => ({ ...word, speaker: word.text === "One." ? "spk_0" : "spk_1" })));
    page.select(3, 4.75);
    browser.record(page, FIRST);
    expect(page.snapshot().takes[0]!.words.map((word) => word.speaker)).toEqual(["spk_1", "spk_1"]);
    await page.saved();
    const corrected = await browser.load(WORDS.map((word) => (word.text === "Four." ? { ...word, text: "Fore!" } : word)));
    expect(corrected.snapshot().captionWords.map((word) => word.text)).toContain("Fore!");
  });

  it("does not use saved takes that are damaged or belong to another recording, and says so", async () => {
    const browser = mockBrowser();
    const page = await browser.load();
    expect(page.unreadable).toBe(false);
    page.select(3, 4.75);
    browser.record(page, FIRST);
    await page.saved();
    const other = await browser.load(WORDS, audio([0, 5]));
    expect(other).toMatchObject({ unreadable: true });
    expect(other.snapshot()).toMatchObject({ durationSeconds: 5, takes: [], selection: null });
    for (const damaged of [{ workflow: "{", audio: new Map() }, { workflow: (await browser.store.load("t-1"))!.workflow, audio: new Map() }]) {
      const session = await RetakeSession.open("t-1", RECORDING, WORDS, { ...browser.store, load: async () => damaged });
      expect(session.unreadable).toBe(true);
      expect(session.snapshot().takes).toEqual([]);
    }
  });
});
