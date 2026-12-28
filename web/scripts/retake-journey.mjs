// Takes the retake journey in a real browser: the app in mock mode, with a synthetic microphone. It
// records two takes that sound different, trims, compares and commits, reloads the page, exports and
// reverts, with the microphone blocked at first and again after the reload. The exported WAV and
// captions are checked against times worked out here, from the sample's transcript and from where the
// sound is in each take's own file, never by the app's code.
//
// Run with `npm run journey`, or `node scripts/retake-journey.mjs --show` to watch. It needs Node 22 or
// later and Chrome or Edge; set CHROME_PATH if it does not find yours. Nothing else to install: it
// speaks the browser's DevTools protocol itself.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const TRACK = "t-episode-12"; // "Episode 12 - Studio at home.wav" in mock mode: the sample, 43 s
const RETAKEN = "The trick is not expensive gear.";
/** The sample's words. Mock mode misspells some, but their times are these. */
const { words } = JSON.parse(readFileSync(join(WEB, "src/mock/sample-transcript.json"), "utf8"));
const word = (text) => words.find((w) => w.text === text);
/** "The trick is not, the trick is not expensive gear.", and where the next sentence starts. */
const passage = { start: word("The").start, end: word("gear.").end, seconds: word("gear.").end - word("The").start, next: word("Hold").start };

// ---------------------------------------------------------------------------------------------
// Checks

function check(what, actual, expected, tolerance = 0) {
  const ok = typeof expected === "number" ? Math.abs(actual - expected) <= tolerance + 1e-9 : actual === expected;
  const show = (value) => (typeof value === "number" ? Number(value.toFixed(3)) : value);
  if (!ok) throw new Error(`${what}: expected ${show(expected)}${tolerance ? ` ± ${tolerance}` : ""}, got ${show(actual)}`);
  console.log(`  ✓ ${what}${typeof expected === "number" ? `: ${show(actual)}` : ""}`);
}

/** Mono 16-bit samples, from a WAV file's bytes. */
function readWav(bytes) {
  const header = [bytes.toString("latin1", 0, 4), bytes.toString("latin1", 8, 16), bytes.readUInt16LE(20), bytes.readUInt16LE(22), bytes.readUInt16LE(34), bytes.toString("latin1", 36, 40)];
  if (header.join() !== "RIFF,WAVEfmt ,1,1,16,data" || bytes.readUInt32LE(40) !== bytes.length - 44) throw new Error(`Not a mono 16-bit WAV: ${header}`);
  const samples = Int16Array.from({ length: (bytes.length - 44) / 2 }, (_, i) => bytes.readInt16LE(44 + i * 2));
  return { samples, rate: bytes.readUInt32LE(24), seconds: samples.length / bytes.readUInt32LE(24) };
}

/** Where the tone is in a take (seconds), and its pitch from how often it changes sign. */
function toneIn({ samples, rate }) {
  const loud = (x) => Math.abs(x) > 1000;
  const first = samples.findIndex(loud);
  const last = samples.findLastIndex(loud);
  let crossings = 0;
  for (let i = first + 1; i <= last; i++) if (samples[i] >= 0 !== samples[i - 1] >= 0) crossings++;
  return { start: first / rate, end: (last + 1) / rate, hertz: (crossings * rate) / 2 / (last - first) };
}

/** The cues of an .srt: when each starts and ends, in seconds, and its text on one line. */
const readSrt = (text) => [...text.matchAll(/(\d+):(\d+):(\d+),(\d+) --> (\d+):(\d+):(\d+),(\d+)\n((?:.+\n)+)/g)].map((m) => {
  const time = (n) => m[n] * 3600 + m[n + 1] * 60 + Number(m[n + 2]) + m[n + 3] / 1000;
  return { start: time(1), end: time(5), text: m[9].trim().replaceAll("\n", " ") };
});

// ---------------------------------------------------------------------------------------------
// The browser

function findBrowser() {
  const { env, platform } = process;
  if (env.CHROME_PATH) return env.CHROME_PATH;
  const places = platform === "win32"
    ? [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean)
      .flatMap((dir) => [join(dir, "Google/Chrome/Application/chrome.exe"), join(dir, "Microsoft/Edge/Application/msedge.exe")])
    : platform === "darwin" ? ["Google Chrome", "Chromium", "Microsoft Edge"].map((name) => `/Applications/${name}.app/Contents/MacOS/${name}`)
    : (env.PATH ?? "").split(":").flatMap((dir) => ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"].map((name) => join(dir, name)));
  const found = places.find((path) => existsSync(path));
  if (!found) throw new Error("Chrome or Edge was not found. Set CHROME_PATH to its executable.");
  return found;
}

/** Starts the browser with a profile of its own and connects to its tab. */
async function openBrowser() {
  const executable = findBrowser();
  const profile = mkdtempSync(join(tmpdir(), "retake-journey-"));
  const browser = spawn(executable, [
    ...(process.argv.includes("--show") ? [] : ["--headless=new"]), "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--autoplay-policy=no-user-gesture-required", "about:blank",
  ], { stdio: "ignore" });
  let gone = false;
  const exited = new Promise((resolve) => { for (const event of ["exit", "error"]) browser.once(event, () => { gone = true; resolve(); }); });
  const close = async () => {
    browser.kill();
    await Promise.race([exited, sleep(3000)]);
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* still in use: it is only a temporary folder */ }
  };

  try {
    const portFile = join(profile, "DevToolsActivePort"); // the browser writes the port it chose here
    for (let waited = 0; !existsSync(portFile) || !readFileSync(portFile, "utf8").includes("\n"); waited += 100) {
      if (gone || waited > 30_000) throw new Error(`The browser did not start: ${executable}`);
      await sleep(100);
    }
    const targets = await (await fetch(`http://127.0.0.1:${readFileSync(portFile, "utf8").split("\n")[0].trim()}/json/list`)).json();
    const socket = new WebSocket(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error("Could not connect to the browser.")); });

    let sent = 0;
    const waiting = new Map();
    socket.onmessage = ({ data }) => { const { id, ...reply } = JSON.parse(data); waiting.get(id)?.(reply); waiting.delete(id); };
    socket.onclose = () => waiting.forEach((resolve) => resolve({ error: { message: "the browser closed" } }));
    const send = async (method, params = {}) => {
      if (socket.readyState !== WebSocket.OPEN) throw new Error(`${method}: the browser closed`);
      const id = ++sent;
      const { result, error } = await new Promise((resolve) => { waiting.set(id, resolve); socket.send(JSON.stringify({ id, method, params })); });
      if (error) throw new Error(`${method}: ${error.message}`);
      return result;
    };
    /** Runs a function in the page, with arguments that survive JSON, and returns what it returns. */
    const run = async (fn, ...args) => {
      const { result, exceptionDetails } = await send("Runtime.evaluate", { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true, userGesture: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    return { send, run, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Replaces the page's microphone, before any of its code runs. Whether it is blocked outlives a reload, as a permission does. */
function mockMicrophone() {
  const context = () => (window.microphone.context ??= new AudioContext());
  window.microphone = {
    /** Someone speaking at a pitch, or nobody. */
    speak(hertz) { this.pitch.frequency.value = hertz || 440; this.voice.gain.value = hertz ? 0.3 : 0; },
  };
  navigator.mediaDevices.getUserMedia = async () => {
    if (sessionStorage.getItem("microphone.blocked")) throw new DOMException("Permission denied", "NotAllowedError");
    const pitch = context().createOscillator();
    const voice = context().createGain();
    const stream = context().createMediaStreamDestination();
    voice.gain.value = 0;
    pitch.connect(voice).connect(stream);
    pitch.start();
    await context().resume();
    Object.assign(window.microphone, { pitch, voice });
    return stream.stream;
  };
}

// ---------------------------------------------------------------------------------------------
// What someone does on the page

function person({ run, send }) {
  /** Waits for a function in the page to return something, and returns that. */
  const until = async (what, fn, ...args) => {
    for (let waited = 0; waited < 20_000; waited += 100) {
      const value = await run(fn, ...args);
      if (value) return value;
      await sleep(100);
    }
    throw new Error(`Waited too long for ${what}.`);
  };
  const sees = (text) => until(`"${text}" to show`, (text) => document.querySelector("main")?.innerText.includes(text), text);
  const press = (label, card = "") => until(`"${label}" to press`, (label, card) => {
    const buttons = [...document.querySelectorAll(`${card && `[aria-label="${card}"]`} button`)];
    const button = buttons.find((b) => b.textContent.trim() === label && !b.disabled);
    button?.click();
    return !!button;
  }, label, card);
  /** Types into a field: the first one in a card whose label starts like this. */
  const type = (card, label, value) => run((card, label, value) => {
    const field = [...document.querySelectorAll(`[aria-label="${card}"] :is(input, textarea)`)].find((f) => f.labels[0].textContent.trim().startsWith(label));
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, value); // so that React notices
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  }, card, label, String(value));
  /** The bytes behind an address on the page, found by the function: a link's file or a player's audio. */
  const bytes = async (what, find, ...args) => Buffer.from(await until(what, `async (...args) => {
    const url = (${find})(...args);
    if (!url) return;
    const file = new FileReader();
    file.readAsDataURL(await (await fetch(url)).blob());
    await new Promise((resolve) => { file.onload = resolve; });
    return file.result.split(",")[1];
  }`, ...args), "base64");

  return {
    sees, press, type,
    /** What a card says, or the whole page. */
    text: (card) => run((card) => document.querySelector(card ? `[aria-label="${card}"]` : "main").innerText, card),
    saved: () => sees("Saved in this browser"),
    allowMicrophone: (allowed) => run((allowed) => { if (allowed) sessionStorage.removeItem("microphone.blocked"); else sessionStorage.setItem("microphone.blocked", "1"); }, allowed),
    async reload() {
      await run(() => { window.beforeReload = true; });
      await send("Page.reload");
      await until("the page to load again", () => !window.beforeReload && !!document.querySelector('[aria-label="Transcript"]'));
    },
    /** Records take `number`: half a second of silence, `seconds` at a pitch, and some more silence. */
    async record(number, hertz, seconds) {
      await press(`Record take ${number}`);
      await sleep(500);
      await run((hertz) => window.microphone.speak(hertz), hertz);
      await sleep(seconds * 1000);
      await run(() => window.microphone.speak(0));
      await sleep(500);
      await press(`Finish take ${number}`);
      return readWav(await bytes(`take ${number}`, (number) => document.querySelector(`audio[aria-label="Take ${number}, trimmed"]`)?.src, number));
    },
    /** Exports, and downloads both files. */
    async download() {
      await press("Export");
      const link = (label) => [...document.querySelectorAll("a[download]")].find((a) => a.textContent.trim() === label)?.href;
      const wav = await bytes("the WAV", link, "Download WAV");
      return { bytes: wav, ...readWav(wav), cues: readSrt((await bytes("the captions", link, "Download captions")).toString()) };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The journey

async function journey(browser, address) {
  const me = person(browser);
  await browser.send("Page.enable"); // or the next line does nothing
  await browser.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${mockMicrophone})()` });
  await browser.send("Page.navigate", { url: `${address}#/tracks/${TRACK}/retake` });

  console.log("Choose the passage");
  await me.press("The", "Transcript");
  await me.press("gear.", "Transcript");
  await me.type("Record", "What you'll say", RETAKEN);
  const original = await me.download();
  check("the original's captions have the next sentence", original.cues.find((cue) => cue.text.startsWith("Hold on,"))?.start, passage.next, 0.001);

  console.log("The microphone is blocked, then allowed");
  await me.allowMicrophone(false);
  await me.press("Open the microphone");
  await me.sees("The browser is blocking the microphone");
  await me.allowMicrophone(true);
  await me.press("Try again");

  console.log("Record two takes");
  const [first, second] = [await me.record(1, 440, 1), await me.record(2, 880, 2)];
  const [low, high] = [toneIn(first), toneIn(second)];
  check("take 1 is the low one (Hz)", low.hertz, 440, 5);
  check("take 2 is the high one (Hz)", high.hertz, 880, 5);

  console.log("Trim and compare");
  const round = (seconds) => Math.round(seconds * 100) / 100;
  const trim = { start: round(high.start - 0.2), end: round(high.end + 0.15) };
  const kept = trim.end - trim.start;
  await me.type("Take 2", "Keep from", trim.start);
  await me.type("Take 2", "to", trim.end);
  await me.sees(`this take ${kept.toFixed(2)} s`);
  const compared = (await me.text("Take 2")).match(/The passage is ([\d.]+) s, this take ([\d.]+) s: ([\d.]+) s shorter/);
  check("the passage's length", Number(compared[1]), passage.seconds, 0.005);
  check("the take's length", Number(compared[2]), kept, 0.005);
  check("the difference", Number(compared[3]), passage.seconds - kept, 0.01);

  console.log("Commit take 2 and reload");
  await me.press("Use this take", "Take 2");
  await me.sees("Take 2 is in place of the passage");
  await me.saved();
  await me.allowMicrophone(false);
  await me.reload();
  await me.sees("Take 2 is in place of the passage");
  await me.sees(`this take ${kept.toFixed(2)} s`);

  console.log("Export");
  const output = await me.download();
  const shift = kept - passage.seconds;
  check("the WAV's length", output.seconds, original.seconds + shift, 0.001);
  const at = (seconds) => Math.round(seconds * output.rate);
  const retaken = toneIn({ rate: output.rate, samples: output.samples.subarray(at(passage.start), at(passage.start + kept)) });
  check("the retake in the WAV is take 2 (Hz)", retaken.hertz, 880, 5);
  check("where it is heard", passage.start + retaken.start, passage.start + high.start - trim.start, 0.001);
  const JOIN = at(0.006); // where the audio fades out and in
  const tail = original.samples.length - at(passage.end);
  const same = (a, b) => Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.byteLength), Buffer.from(b.buffer, b.byteOffset, b.byteLength)) === 0;
  check("everything before the passage is untouched", same(output.samples.subarray(0, at(passage.start) - JOIN), original.samples.subarray(0, at(passage.start) - JOIN)), true);
  check("everything after it is untouched, and moved", same(output.samples.subarray(-tail + JOIN), original.samples.subarray(-tail + JOIN)), true);
  const cue = (text) => output.cues.find((c) => c.text.startsWith(text));
  check("the captions have the retake's words", cue("The trick")?.text, RETAKEN);
  check("when they start (its speech, found to 20 ms)", cue("The trick").start, passage.start + high.start - trim.start, 0.021);
  check("when they end", cue("The trick").end, passage.start + high.end - trim.start, 0.021);
  check("when the next sentence starts", cue("Hold on,").start, passage.next + shift, 0.001);

  console.log("The microphone is blocked again: nothing is lost, and a third take clears it");
  await me.press("Open the microphone");
  await me.sees("The browser is blocking the microphone");
  await me.sees("Take 2 is in place of the passage");
  check("the export is still the same", same((await me.download()).samples, output.samples), true);
  await me.allowMicrophone(true);
  await me.press("Try again");
  await me.record(3, 660, 0.5);
  check("no more is said about it", (await me.text()).includes("blocking the microphone"), false);

  console.log("Revert");
  await me.press("Revert to the original");
  await me.sees("The recording is as it was");
  const reverted = await me.download();
  check("the WAV is the original, byte for byte", reverted.bytes.equals(original.bytes), true);
  check("so are the captions", JSON.stringify(reverted.cues), JSON.stringify(original.cues));
  check("the takes are still there", (await me.text()).match(/^Take \d$/gm)?.length, 3);
}

const server = await createServer({ root: WEB, mode: "mock", logLevel: "error", server: { port: 5199, strictPort: false } });
await server.listen();
let browser;
try {
  browser = await openBrowser();
  await Promise.race([
    journey(browser, server.resolvedUrls.local[0]),
    sleep(120_000, undefined, { ref: false }).then(() => { throw new Error("It took more than two minutes."); }),
  ]);
  console.log("The retake journey works.");
} catch (error) {
  process.exitCode = 1;
  console.error(`\nThe journey stopped: ${error instanceof Error ? error.message : error}`);
  const shot = await browser?.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }).catch(() => undefined);
  if (shot) {
    mkdirSync(join(WEB, "screenshots"), { recursive: true });
    writeFileSync(join(WEB, "screenshots/retake-journey.png"), Buffer.from(shot.data, "base64"));
    console.error("What the page looked like: web/screenshots/retake-journey.png");
  }
} finally {
  await browser?.close();
  await server.close();
}
