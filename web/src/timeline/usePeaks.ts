// Waveform peaks for a track's audio, computed in the browser and cached in memory per track and
// source for the page's lifetime.
//
// The file is streamed and read a piece at a time (decode.ts), so an hour of audio never sits decoded
// in memory: pieces of a few MB are decoded by an OfflineAudioContext at DECODE_RATE and reduced to
// peaks (about 12 MB for an hour, all levels). Any failure (CORS, an unsupported codec, a file that
// cannot be cut into pieces and is too large to decode whole) leaves the timeline without a
// waveform; it still shows words and edits.
import { useEffect, useRef, useState } from "react";
import { TooLarge, streamPeaks, type Decoder } from "./decode";
import { buildLevels, type Peaks } from "./waveform";

/** Sample rate the audio is decoded at: plenty for a waveform's shape, an eighth of the memory of 64 kHz-ish audio. */
export const DECODE_RATE = 8000;

export type PeaksState =
  | { status: "loading" }
  | { status: "ready"; levels: Peaks[] }
  | { status: "failed"; reason: string };

const cache = new Map<string, Promise<Peaks[]>>();

/** The cache key: the track, the source and the object (presigned query strings change, the object does not). */
export function peaksKey(trackId: string, source: string, url: string): string {
  let path = url;
  try { path = new URL(url, "http://x").pathname; } catch { /* keep the whole URL */ }
  return `${trackId}:${source}:${path}`;
}

/** Decodes one piece with an OfflineAudioContext at DECODE_RATE (the browser resamples while decoding). */
export const decodePiece: Decoder = async (bytes) => {
  const context = new OfflineAudioContext(1, 1, DECODE_RATE);
  const buffer = await context.decodeAudioData(bytes.slice().buffer);
  return { channels: Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c)), sampleRate: buffer.sampleRate };
};

async function decode(url: string): Promise<Peaks[]> {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
  return buildLevels(await streamPeaks(response.body, decodePiece));
}

/** Why reading a recording failed, for the user. `use` is what it was read for: "draw", "scan". */
export function audioProblem(error: unknown, use: string): string {
  return error instanceof TooLarge ? `the file is too large to ${use}`
    : error instanceof TypeError ? "the audio could not be downloaded"
    : error instanceof DOMException || (error instanceof Error && error.name === "EncodingError") ? "this audio format could not be decoded"
    : "the audio could not be read";
}

/** Loads (once per key) the peaks of `url`. Nothing is fetched while `url` is undefined. */
export function usePeaks(key: string | undefined, url: string | undefined): PeaksState | undefined {
  const [state, setState] = useState<{ key: string; value: PeaksState }>();
  // Fresh presigned URLs for the same object do not start another download.
  const urlRef = useRef(url);
  urlRef.current = url;
  useEffect(() => {
    const url = urlRef.current;
    if (!key || !url) return;
    let live = true;
    let promise = cache.get(key);
    if (!promise) {
      promise = decode(url);
      cache.set(key, promise);
      // A failure is not kept: opening the timeline again (or fresh URLs) tries again.
      promise.catch(() => cache.delete(key));
    }
    promise.then(
      (levels) => { if (live) setState({ key, value: { status: "ready", levels } }); },
      (error: unknown) => { if (live) setState({ key, value: { status: "failed", reason: audioProblem(error, "draw") } }); });
    return () => { live = false; };
  }, [key]);
  return key && state?.key === key ? state.value : key ? { status: "loading" } : undefined;
}
