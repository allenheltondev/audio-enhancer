// The whole retake workflow in a real browser, against mock mode: two takes from the browser's fake microphone,
// trimmed, compared, put in the original's place, reloaded, exported and reverted.
//
// The times the files should have are worked out here, from the sample transcript and the trims typed below, and the
// files are read by the test itself: nothing to compare with comes from the app.
import { expect, test, type Locator, type Page } from "@playwright/test";
import transcript from "../src/mock/sample-transcript.json" with { type: "json" };

const { words } = transcript;
/** The passage read again: "Today we are talking about", words 5 to 9, 2.389 s. */
const START = words[5]!.start;
const PASSAGE = words[9]!.end - START;
/** The sample recording goes on after its last word: 0.8 s of silence, and 0.09 s of the echo put on it (scripts/make-sample.mjs). */
const RECORDING = words[words.length - 1]!.end + 0.8 + 0.09;
/** What the test keeps of the second take, 0.25 to 2.75 s, and so how much later everything after it is. */
const KEPT = 2.5;
const SHIFT = KEPT - PASSAGE;

const srtTime = (seconds: number) => new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23).replace(".", ",");
/** Where the captions have to start a new cue: at every sentence but the one the passage begins. */
const sentences = words.filter((word, i) => i !== 5 && (i === 0 || /[.?!]$/.test(words[i - 1]!.text)));
const cueStarts = (shift: number) => sentences.map(({ start }) => srtTime(start < START ? start : start + shift));

/** Picks words first..last in the transcript of the recording, and opens the retake of them. */
async function retake(page: Page, first: number, last: number) {
  await page.goto("/#/tracks/t-episode-12");
  await page.locator(`.w[data-i="${first}"]`).click();
  await page.locator(`.w[data-i="${last}"]`).click({ modifiers: ["Shift"] });
  await page.getByRole("button", { name: "Retake" }).click();
}

const takeRow = (page: Page, n: number) => page.getByRole("listitem", { name: `Take ${n}`, exact: true });

/** Records take n for at least that many seconds. */
async function record(page: Page, n: number, seconds: number) {
  await page.getByRole("button", { name: `Record Take ${n}`, exact: true }).click();
  await expect(page.getByRole("timer")).toHaveText(new RegExp(`^0:0[${seconds}-9]$`));
  await page.getByRole("button", { name: `Finish Take ${n}`, exact: true }).click();
  await expect(takeRow(page, n)).toBeVisible();
}

const trims = (row: Locator) => row.getByRole("spinbutton");
async function trim(row: Locator, start: string, end: string) {
  await trims(row).first().fill(start);
  await trims(row).last().fill(end);
}

/** Exports, and opens the two files the page offers: the WAV (kept in the page: it is large) and the captions. */
async function exportFiles(page: Page) {
  await page.getByRole("button", { name: "Export WAV and captions" }).click();
  const audio = page.getByRole("link", { name: "Download audio" });
  const captions = page.getByRole("link", { name: "Download captions" });
  const wav = await audio.evaluateHandle(async (link: HTMLAnchorElement) => {
    const file = await (await fetch(link.href)).arrayBuffer();
    const header = new DataView(file);
    const [channels, rate, bits] = [header.getUint16(22, true), header.getUint32(24, true), header.getUint16(34, true)];
    const samples = new Int16Array(file, 44);
    return { channels, rate, bits, samples, said: header.getUint32(40, true) / 2, seconds: samples.length / channels / rate };
  });
  const srt = await captions.evaluate(async (link: HTMLAnchorElement) => (await fetch(link.href)).text());
  return { wav, srt, names: [await audio.getAttribute("download"), await captions.getAttribute("download")] };
}

test("two takes, trimmed, compared, committed, reloaded, exported and reverted", async ({ page }) => {
  // While the tab says so the browser refuses the microphone, as it does when the user blocks it.
  await page.addInitScript(() => {
    const devices = navigator.mediaDevices;
    const open = devices.getUserMedia.bind(devices);
    devices.getUserMedia = (constraints) => (sessionStorage.getItem("test.refuse")
      ? Promise.reject(new DOMException("Permission denied", "NotAllowedError")) : open(constraints));
  });
  const [first, second, result] = [takeRow(page, 1), takeRow(page, 2), page.getByRole("region", { name: "Result" })];

  await retake(page, 5, 9);
  await expect(page.getByRole("article", { name: "Passage" }).locator("mark")).toHaveText("Today we are talking about");
  await record(page, 1, 2);
  await record(page, 2, 3);

  await trim(first, "0.5", "1.75");
  await expect(first).toContainText("1.25s, 1.14s shorter than the original");
  await trim(second, "0.25", "9");
  await expect(second.getByRole("alert"), "a take has no ninth second").toContainText("Keep a part of the take");
  await trim(second, "0.25", "2.75");
  await expect(second.getByRole("alert")).toHaveCount(0);
  await expect(second).toContainText("2.5s, 0.11s longer than the original");
  await expect(first).toContainText("1.25s, 1.14s shorter than the original");

  await first.getByRole("button", { name: "Use Take 1" }).click();
  await expect(result).toContainText("Take 1 is in use.");
  await second.getByRole("button", { name: "Use Take 2" }).click();
  await expect(result).toContainText("Take 2 is in use.");

  // The browser refuses the microphone after the reload: nothing is lost, and allowing it is enough to go on.
  await expect(page.getByText("Saved in this browser")).toBeVisible();
  await page.evaluate(() => sessionStorage.setItem("test.refuse", "1"));
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("The browser is blocking the microphone for this site.");
  await expect(page.getByRole("button", { name: "Record Take 3" })).toBeDisabled();
  await expect(trims(first).first()).toHaveValue("0.50");
  await expect(trims(first).last()).toHaveValue("1.75");
  await expect(trims(second).first()).toHaveValue("0.25");
  await expect(trims(second).last()).toHaveValue("2.75");
  await expect(result).toContainText("Take 2 is in use.");
  await page.evaluate(() => sessionStorage.removeItem("test.refuse"));
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("button", { name: "Record Take 3" })).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);

  const edited = await exportFiles(page);
  expect(edited.names).toEqual(["Episode 12 - Studio at home-retake.wav", "Episode 12 - Studio at home-retake.srt"]);
  const { seconds, rate, said, length, ...format } = await edited.wav.evaluate(({ samples, ...wav }) => ({ ...wav, length: samples.length }));
  expect(format).toEqual({ channels: 1, bits: 16 });
  expect(said, "the header's length is the file's").toBe(length);
  // The sample is an MP3, and decoders can leave some of its padding on. Further down the two exports are compared to the sample.
  expect(Math.abs(seconds - (RECORDING - PASSAGE + KEPT)), `${seconds} s`).toBeLessThan(0.05);
  const cues = edited.srt.match(/^\S+(?= --> )/gm)!;
  expect(cues).toEqual(expect.arrayContaining(cueStarts(SHIFT)));
  expect(cues, "one more: the passage's own sentence").toContainEqual(expect.stringMatching(/^00:00:0[2-5],/));

  // Reverting takes the retake's files away, and exports the recording as it was.
  await result.getByRole("button", { name: "Revert to the original" }).click();
  await expect(result).toContainText("The original passage is in use.");
  await expect(result.getByRole("link")).toHaveCount(0);
  const original = await exportFiles(page);
  expect(original.names).toEqual(["Episode 12 - Studio at home.wav", "Episode 12 - Studio at home.srt"]);
  expect(original.srt.match(/^\S+(?= --> )/gm)).toEqual(expect.arrayContaining(cueStarts(0)));

  // The two files side by side: the same up to the passage and, SHIFT later, the same after it, to the sample.
  const compared = await page.evaluate(({ edited, original, START, PASSAGE, KEPT }) => {
    const frame = (time: number) => Math.round(time * edited.rate);
    const fade = frame(0.005); // half of the crossfade at a join
    const different = (from: number, to: number, later: number) => {
      let n = 0;
      for (let i = from; i < to; i++) if (edited.samples[i] !== original.samples[i - later]) n++;
      return n / (to - from);
    };
    const later = edited.samples.length - original.samples.length;
    return {
      laterBy: later / edited.rate, before: different(0, frame(START) - fade, 0), after: different(frame(START + KEPT) + fade, edited.samples.length, later),
      inside: different(frame(START) + fade, frame(START + Math.min(KEPT, PASSAGE)) - fade, 0),
    };
  }, { edited: edited.wav, original: original.wav, START, PASSAGE, KEPT });
  expect(Math.abs(compared.laterBy - SHIFT)).toBeLessThan(2 / rate);
  expect(compared).toMatchObject({ before: 0, after: 0 });
  expect(compared.inside, "the passage is another recording").toBeGreaterThan(0.5);
});

test("takes of one passage are not replaced by going to another", async ({ page }) => {
  await retake(page, 5, 9);
  await record(page, 1, 1);
  await expect(page.getByText("Saved in this browser")).toBeVisible();
  await page.getByRole("link", { name: "Back to the recording" }).click();

  await retake(page, 1, 3);
  await expect(page.getByRole("status")).toContainText("This recording already has 1 take of another passage: Today we are talking about");
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: "Discard and start here" }).click();
  await page.getByRole("link", { name: "Go to that take" }).click();
  await expect(takeRow(page, 1)).toBeVisible();

  await page.goBack();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Discard and start here" }).click();
  await expect(page.getByRole("article", { name: "Passage" }).locator("mark")).toHaveText("back to the");
  await expect(page.getByRole("button", { name: "Record Take 1" })).toBeEnabled();
  await page.reload();
  await expect(page.getByRole("button", { name: "Record Take 1" })).toBeEnabled();
  await expect(takeRow(page, 1)).toHaveCount(0);
});
