// The audio behind the runner's chunk descriptors, one chunk at a time.
//
// The file is streamed and decoded in pieces of a few MB (timeline/decode.ts) and dealt out along the
// chunks, so what is in memory is one piece and one chunk (30 s), however long the recording. After each
// chunk the browser gets a turn, so the page stays responsive, and a canceled scan stops there, which
// ends the download too. Unit tested in chunks.test.ts.
import { streamPieces, type Decoder } from "../timeline/decode";
import type { CheckContext, Chunk } from "./runner";

/** One chunk of the recording, decoded: an array per channel, whose first sample is at the chunk's start. */
export interface ChunkAudio {
  chunk: Chunk;
  sampleRate: number;
  channels: readonly Float32Array[];
}

/**
 * Hands `visit` the audio of every chunk of the scan, in order, and reports progress as it goes. The last
 * one is short when the audio ends inside it. Rejects when the audio cannot be read or the scan is canceled.
 */
export async function readChunks(ctx: Pick<CheckContext, "chunks" | "isCancelled" | "reportProgress">, stream: ReadableStream<Uint8Array>,
  decode: Decoder, visit: (audio: ChunkAudio) => void): Promise<void> {
  const { chunks } = ctx;
  let next = 0;
  /** The audio of chunk `next` so far. */
  let filling: { sampleRate: number; channels: Float32Array[]; length: number } | undefined;

  const deliver = async () => {
    const { sampleRate, channels, length } = filling!;
    filling = undefined;
    visit({ chunk: chunks[next++]!, sampleRate, channels: channels.map((samples) => samples.subarray(0, length)) });
    ctx.reportProgress(next / chunks.length);
    await nextTask();
  };

  await streamPieces(stream, decode, async (piece, sampleRate, start, skip = 0) => {
    // Positions are in samples from the start of the recording.
    const first = Math.round(start * sampleRate);
    const end = first + (piece[0]?.length ?? 0);
    let at = first + skip;
    while (next < chunks.length && at < end) {
      if (ctx.isCancelled()) throw new Error("The scan was canceled.");
      const from = Math.round(chunks[next]!.startSeconds * sampleRate);
      const to = Math.round(chunks[next]!.endSeconds * sampleRate);
      const target = filling ??= { sampleRate, channels: piece.map(() => new Float32Array(to - from)), length: 0 };
      at = Math.max(at, from); // pieces may overlap by a few samples where they join
      const stop = Math.min(end, to);
      if (stop > at) {
        target.channels.forEach((samples, c) => samples.set((piece[c] ?? piece[0]!).subarray(at - first, stop - first), at - from));
        target.length = Math.max(target.length, stop - from);
        at = stop;
      }
      if (at < to) break; // the rest of this chunk is in the next piece
      await deliver();
    }
  });
  if (filling) await deliver();
  if (!next && chunks.length) throw new Error("The file has no audio."); // not the same as audio with nothing wrong
}

/** Lets the browser handle input and paint before going on. A message, because background tabs hold timers back. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(null);
  });
}
