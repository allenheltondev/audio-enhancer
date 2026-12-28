// @vitest-environment happy-dom
// The whole retake journey, clicked through the real app in mock mode, in a simulated browser. The
// microphone and the original's audio are stand-ins with known samples, IndexedDB lasts across a
// reload, and the exported files are checked against times worked out by hand.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { StrictMode, act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listSessions } from "../recorder/store";
import { readSrtFile, readWavFile, wavOf } from "./fixtures";

const RATE = 8000;
const ORIGINAL_FRAMES = 345_600; // 43.2 s, a second longer than the sample transcript
/** The original's sample at a frame: the count starts again every 3.75 s, so a splice anywhere else shows. */
const originalSample = (frame: number) => (frame % 30_011) + 1;

const microphone = {
  /** The name of the error it fails to open with, if it does. */
  fails: undefined as string | undefined,
  asked: 0,
  /** Streams that were opened and not let go. */
  open: 0,
  hear: undefined as ((event: { data: Float32Array }) => void) | undefined,
};
/** The object URLs in use, with their contents. */
const objects = new Map<string, Blob>();
/** The browser's OK / Cancel question. */
const confirmed = vi.fn<(question: string) => boolean>();

function standIns(original: ArrayBuffer) {
  const mediaDevices = {
    async getUserMedia() {
      microphone.asked++;
      if (microphone.fails) throw new DOMException("It did not open", microphone.fails);
      microphone.open++;
      const tracks = [{ stop: () => { microphone.open--; }, getSettings: () => ({ deviceId: "mic" }) }];
      return { getTracks: () => tracks, getAudioTracks: () => tracks };
    },
    enumerateDevices: async () => [{ kind: "audioinput", deviceId: "mic", label: "Desk mic", groupId: "" }],
  };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: mediaDevices });
  const node = { connect: (to: unknown) => to, gain: { value: 1 } };
  vi.stubGlobal("AudioContext", class {
    sampleRate = RATE;
    destination = node;
    audioWorklet = { addModule: async () => {} };
    createGain = () => node;
    createMediaStreamSource = () => node;
    resume = async () => {};
    close = async () => {};
  });
  vi.stubGlobal("AudioWorkletNode", class {
    connect = node.connect;
    port = { set onmessage(listener: typeof microphone.hear) { microphone.hear = listener; } };
  });
  vi.stubGlobal("confirm", confirmed);
  vi.stubGlobal("fetch", async () => ({ ok: true, blob: async () => new Blob([original], { type: "audio/wav" }) }));
  vi.spyOn(URL, "createObjectURL").mockImplementation((object) => {
    const url = `blob:${crypto.randomUUID()}`;
    objects.set(url, object as Blob);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => { objects.delete(url); });
}

let root: Root | undefined;

/** Opens the page as a browser does: the app from scratch, on whatever the last visit stored. */
async function load() {
  vi.resetModules();
  const [{ App }, { createMockApi }, { createMockAuth }] = await Promise.all([import("../App"), import("../mock/mockServices"), import("../mock/mockAuth")]);
  location.hash = "#/retake/t-episode-12";
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const app = createElement(App, { services: { api: createMockApi(), auth: createMockAuth(), mock: true } });
  await act(async () => root!.render(createElement(StrictMode, null, app)));
  await until(() => text("[aria-label=Result] p"));
}

async function leave() {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
}

/** What `find` finds, once the page has it. */
async function until<T>(find: () => T | null | undefined | false): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const found = find();
    if (found) return found;
    await act(() => new Promise<void>((resolve) => { setTimeout(resolve, 10); }));
  }
  throw new Error(`Not on the page after 3 s: ${String(find)}\n${document.body.textContent}`);
}
const text = (selector: string) => document.querySelector(selector)?.textContent ?? undefined;
const take = (n: number) => `li[aria-label="Take ${n}"]`;
const press = async (name: string, within = "main") => {
  const button = await until(() => [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)]
    .find((b) => !b.disabled && (b.getAttribute("aria-label") ?? b.textContent).trim() === name));
  await act(async () => button.click());
};
const enter = (selector: string, value: string) => act(async () => {
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field) as object, "value")!.set!.call(field, value); // as typed, not as React sets it
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const trim = async (n: number, start: number, end: number) => {
  await enter(`${take(n)} label:nth-of-type(1) input`, String(start));
  await enter(`${take(n)} label:nth-of-type(2) input`, String(end));
};

/** Records a take: stretches of [seconds, level], in batches as the audio worklet sends them. */
async function record(n: number, ...parts: [number, number][]) {
  await press(`Record take ${n}`);
  const samples = Float32Array.from(parts.flatMap(([seconds, level]) => new Array<number>(seconds * RATE).fill(level)));
  await act(async () => { for (let i = 0; i < samples.length; i += 4096) microphone.hear!({ data: samples.slice(i, i + 4096) }); });
  await press("Stop");
}

/** Chooses "The trek is not, the trek is not expensive gear.": from 13.081 to 17.491 s, so 4.41 s. */
async function choosePassage() {
  const words = [...document.querySelectorAll<HTMLButtonElement>(".retake-word")];
  const first = words.findIndex((word) => word.textContent === "The");
  await act(async () => words[first]!.click());
  await act(async () => words[first + 9]!.click());
}

async function exported() {
  await press("Export WAV and captions");
  const file = (type: string) => until(() => objects.get(document.querySelector<HTMLAnchorElement>(`a[download$="-retake.${type}"]`)?.href ?? ""));
  return { audio: await readWavFile(await file("wav")), captions: await readSrtFile(await file("srt")) };
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(microphone, { fails: undefined, asked: 0, open: 0 });
  vi.stubGlobal("indexedDB", new IDBFactory());
  standIns(await wavOf(ORIGINAL_FRAMES, originalSample, { rate: RATE }));
});
afterEach(async () => {
  await leave();
  expect(microphone.open, "microphones left open").toBe(0);
  expect([...objects.keys()], "object URLs left behind").toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the retake journey", () => {
  it("records two takes, trims, compares, commits, reloads, exports and reverts", { timeout: 30_000 }, async () => {
    await load();
    await choosePassage();
    expect(text("[aria-label=Takes]")).toContain("The original passage is 4.41s long.");
    await enter("textarea", "The trick is not expensive gear.");

    // The browser refuses the microphone at first.
    microphone.fails = "NotAllowedError";
    await press("Turn on the microphone");
    expect(await until(() => text("[aria-label=Takes] .alert"))).toContain("The browser is blocking the microphone");
    microphone.fails = undefined;
    await press("Try again");

    // Two takes, each with silence before and after the voice.
    await record(1, [1, 0], [3, -0.25], [0.5, 0]);
    expect(await until(() => text(`${take(1)} p`))).toBe("Keeps 4.5s of 4.5s: 0.09s longer than the original.");
    const audio = document.querySelector<HTMLAudioElement>("fieldset > audio")!;
    await press("Play take 1");
    expect(audio.paused).toBe(false);
    await record(2, [0.5, 0], [2, -0.5], [0.5, 0]);
    expect(await until(() => text(`${take(2)} p`))).toBe("Keeps 3s of 3s: 1.41s shorter than the original.");
    await trim(2, 0.25, 2.75);
    expect(text(`${take(2)} p`)).toBe("Keeps 2.5s of 3s: 1.91s shorter than the original.");
    expect(text(`${take(1)} p`)).toContain("4.5s of 4.5s");
    expect(audio.paused, "recording stops what is playing").toBe(true);

    // Listening to compare: only what is kept of the take plays.
    await press("Play take 2");
    expect(audio.src).toMatch(/#t=0.25,2.75$/);
    await until(() => text(`${take(2)} [aria-label="Stop take 2"]`));
    audio.currentTime = 2.76;
    await until(() => text(`${take(2)} [aria-label="Play take 2"]`));
    expect(audio.paused).toBe(true);

    // 43.2 - 4.41 + 4.5 with the first take, 43.2 - 4.41 + 2.5 with the second.
    await press("Use this take", take(1));
    expect(text("[aria-label=Result] p")).toBe("Take 1 is in the recording, now 0:43.290 long. The original is 0:43.200.");
    await press("Use this take", take(2));
    const committed = "Take 2 is in the recording, now 0:41.290 long. The original is 0:43.200.";
    expect(text("[aria-label=Result] p")).toBe(committed);

    const asked = microphone.asked;
    await leave();
    expect(microphone.open).toBe(0);
    await load();
    expect(text("[aria-label=Result] p")).toBe(committed);
    expect(text(`${take(1)} p`)).toBe("Keeps 4.5s of 4.5s: 0.09s longer than the original.");
    expect(text(`${take(2)} p`)).toBe("Keeps 2.5s of 3s: 1.91s shorter than the original.");
    expect(document.querySelectorAll(".retake-word[aria-pressed=true]")).toHaveLength(10);
    expect(microphone.asked, "a page load does not ask for the microphone").toBe(asked);

    // Refused again: the takes and the one in use stay.
    microphone.fails = "NotAllowedError";
    await press("Turn on the microphone");
    await until(() => text("[aria-label=Takes] .alert"));
    expect(text("[aria-label=Result] p")).toBe(committed);
    expect(document.querySelectorAll("[aria-label=Takes] li")).toHaveLength(2);

    // The kept 0.25 to 2.75 s of the take plays from 13.081 to 15.581 s, its voice (0.5 to 2.5 s) from
    // 13.331 to 15.331 s, and then the original goes on from 17.491 s.
    const { audio: wav, captions } = await exported();
    expect(wav).toMatchObject({ channels: 1, rate: RATE, seconds: 41.29 });
    const frame = (seconds: number) => Math.round(seconds * RATE);
    const expected = (i: number) => (i < frame(13.081) ? originalSample(i)
      : i < frame(13.331) ? 0 : i < frame(15.331) ? -16384 : i < frame(15.581) ? 0
      : originalSample(i - frame(15.581) + frame(17.491)));
    const fades = (i: number) => [13.081, 15.581].some((join) => Math.abs(i - frame(join)) <= 40);
    expect(wav.samples.findIndex((sample, i) => sample !== expected(i) && !fades(i))).toBe(-1);
    expect(captions).toHaveLength(11);
    expect(captions[0]).toEqual([0.4, 2.51, "Welcome back to the show."]);
    expect(captions[3]).toEqual([13.331, 15.331, "The trick is not expensive gear."]);
    expect(captions[4]).toEqual([16.381, 20.439, "Hold on, let me check my levels real quick."]); // 18.291 to 22.349, less 1.91
    expect(captions[10]).toEqual([39.067, 40.31, "Let's try it."]); // 40.977 to 42.22, less 1.91

    await press("Revert to the original");
    expect(text("[aria-label=Result] p")).toBe("The recording is the original, 0:43.200 long.");
    expect(document.querySelector("a[download]")).toBeNull(); // the files held the take
    const original = await exported();
    expect(original.audio.samples).toHaveLength(ORIGINAL_FRAMES);
    expect(original.audio.samples.findIndex((sample, i) => sample !== originalSample(i))).toBe(-1);
    expect(original.captions[3]).toEqual([13.081, 17.491, "The trek is not, the trek is not expensive gear."]);
    expect(original.captions[10]).toEqual([40.977, 42.22, "Let's try it."]);

    // The takes are not recordings of their own: the recordings page has none to offer.
    expect(await listSessions()).toEqual([]);

    confirmed.mockReturnValueOnce(true);
    await press("Start over");
    await until(() => !document.querySelector("[aria-label=Takes]") && text("[aria-label=Result] p"));
    await leave();
    await load();
    expect(document.querySelector("[aria-label=Takes]")).toBeNull();
  });

  it("says why nothing was recorded or changed", async () => {
    await load();
    await choosePassage();
    microphone.fails = "NotFoundError"; // not a refusal: there is none
    await press("Turn on the microphone");
    expect(await until(() => text("fieldset > .alert"))).toContain("No microphone was found.");
    microphone.fails = undefined;
    await press("Turn on the microphone");
    expect(text("fieldset > .alert")).toBeUndefined();
    await record(1);
    expect(await until(() => text("fieldset > .alert"))).toBe("Nothing was recorded. Check the microphone, then try again.");
    await record(1, [1, -0.5]);
    await until(() => text(take(1)));
    expect(text("fieldset > .alert")).toBeUndefined();
    await enter(`${take(1)} label:nth-of-type(2) input`, "0"); // the end onto the start
    expect(text("fieldset > .alert")).toMatch(/ends after it starts/);
    expect(text(`${take(1)} p`)).toContain("Keeps 1s of 1s");
    confirmed.mockReturnValueOnce(false);
    await press("Start over");
    expect(confirmed).toHaveBeenLastCalledWith("Discard the takes? They can't be brought back.");
    expect(text(take(1))).toBeTruthy();
  });

  it("warns when the browser cannot keep the takes, and starts afresh from a save it cannot read", async () => {
    await load();
    const open = vi.spyOn(indexedDB, "open").mockImplementation(() => { throw new DOMException("No storage", "SecurityError"); });
    await choosePassage();
    expect(await until(() => text("fieldset > .alert"))).toContain("could not save your takes");
    open.mockRestore();
    await press("Turn on the microphone");
    await record(1, [1, -0.5]);
    await until(() => text(take(1)) && !text("fieldset > .alert"));

    const { saveRetake } = await import("./retakeStore");
    await saveRetake("t-episode-12", { workflow: "{}", takes: new Map() });
    await leave();
    await load();
    expect(text("[aria-label=Result] p")).toBe("The recording is the original, 0:43.200 long.");
    expect(document.querySelector("[aria-label=Takes]")).toBeNull();
  });
});
