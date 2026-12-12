// Builds the mock-mode sample: a short two-voice conversation, with a few filler words for the
// "Remove filler words" action to find, long pauses for the pause tools, a false start and an
// ad-lib that are not in the blog post it narrates (off-script), and its word-timed transcript.
// Needs espeak-ng and ffmpeg. Run with `npm run sample`; the output is committed, so this only
// needs re-running if the script changes.
//
// Each word is synthesized on its own, trimmed and laid end to end with known gaps, so the
// transcript timings are exact (not estimated). The price is choppy, robotic prosody.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OUT = new URL("../src/mock/", import.meta.url).pathname;
const RATE = 22050;
const WORD_GAP = 0.07;
const SENTENCE_GAP = 0.35;
const LEAD_IN = 0.4;

const VOICES = { spk_0: "en-us", spk_1: "en-us+f3" };
/** [speaker, pause before (seconds), text] */
const LINES = [
  ["spk_0", 0, "Welcome back to the show. Today we are talking about how to make a home recording sound like it came from a studio."],
  ["spk_0", 1.8, "The trick is not, the trick is not expensive gear."],
  ["spk_0", 0.8, "Hold on, let me check my levels real quick."],
  ["spk_1", 1.2, "So, uh, what is it, then?"],
  ["spk_0", 0.6, "Mostly, um, it is a quiet room, a steady distance from the microphone, and a little help from software."],
  ["spk_1", 2.4, "Hmm. That sounds easy enough. Let's try it."],
];
/** Words the fake recognizer is "unsure" about. */
const LOW_CONFIDENCE = new Set(["Mostly,", "microphone,"]);

const dir = mkdtempSync(join(tmpdir(), "sample-"));
const ff = (args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { maxBuffer: 1 << 28 });

function speak(word, voice) {
  const wav = join(dir, "w.wav");
  execFileSync("espeak-ng", ["-v", voice, "-s", "165", "-w", wav, word]);
  const trim = "silenceremove=start_periods=1:start_threshold=-45dB";
  const raw = ff(["-i", wav, "-af", `${trim},areverse,${trim},areverse`, "-ac", "1", "-ar", String(RATE), "-f", "s16le", "-"]);
  return new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
}

const chunks = [];
const words = [];
let t = 0;
const silence = (seconds) => { chunks.push(new Int16Array(Math.round(seconds * RATE))); t += Math.round(seconds * RATE) / RATE; };
silence(LEAD_IN);

for (const [speaker, pause, text] of LINES) {
  if (pause) silence(pause);
  for (const [i, word] of text.split(" ").entries()) {
    if (i > 0) silence(/[.?!]$/.test(text.split(" ")[i - 1]) ? SENTENCE_GAP : WORD_GAP);
    const pcm = speak(word.replace(/[,.?!]/g, ""), VOICES[speaker]);
    const start = t;
    chunks.push(pcm);
    t += pcm.length / RATE;
    words.push({ text: word, start: round(start), end: round(t), confidence: LOW_CONFIDENCE.has(word) ? 0.58 : 0.97, speaker });
  }
}
silence(0.8);

function round(x) { return Math.round(x * 1000) / 1000; }

const total = chunks.reduce((n, c) => n + c.length, 0);
const pcm = new Int16Array(total);
let offset = 0;
for (const c of chunks) { pcm.set(c, offset); offset += c.length; }
const clean = join(dir, "clean.raw");
writeFileSync(clean, Buffer.from(pcm.buffer));
const input = ["-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", clean];
const mp3 = ["-ac", "1", "-ar", String(RATE), "-codec:a", "libmp3lame", "-b:a", "48k"];

// "Enhanced": the clean synthesis, gently EQ'd and levelled.
ff([...input, "-af", "highpass=f=70,equalizer=f=3000:t=q:w=1:g=3,loudnorm=I=-18", ...mp3, join(OUT, "sample-enhanced.mp3")]);
// "Original": quieter, roomy, with hiss and mains hum on top.
ff([...input,
  "-f", "lavfi", "-i", `anoisesrc=color=pink:amplitude=0.06:sample_rate=${RATE}:duration=${total / RATE}`,
  "-f", "lavfi", "-i", `sine=frequency=60:sample_rate=${RATE}:duration=${total / RATE}`,
  "-filter_complex",
  "[0]volume=0.9,aecho=0.8:0.6:45|90:0.35|0.2,lowpass=f=5000[v];[2]volume=0.05[h];[v][1][h]amix=inputs=3:normalize=0[out]",
  "-map", "[out]", ...mp3, join(OUT, "sample-original.mp3")]);

writeFileSync(join(OUT, "sample-transcript.json"), `{ "words": [\n${words.map((w) => `  ${JSON.stringify(w)}`).join(",\n")}\n] }\n`);
rmSync(dir, { recursive: true });
console.log(`${words.length} words, ${(total / RATE).toFixed(1)} s`);
