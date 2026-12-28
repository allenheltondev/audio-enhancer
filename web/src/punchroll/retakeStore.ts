// Keeps retakes in IndexedDB so that a reload or a closed tab does not lose them: for each track the
// serialized workflow and, beside it, the audio of each take. A save is one transaction, so the two
// always belong together. It fails soft like the recorder's store, but tells the caller: takes that
// will not survive a reload are something the page has to say.
import { done, finished } from "../recorder/store";
import type { RetakeStore } from "./retakeSession";

const DB = "audio-enhancer-retakes";

async function attempt<T>(fallback: T, run: (db: IDBDatabase) => Promise<T>): Promise<T> {
  try {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("workflows"); // key: track id
      request.result.createObjectStore("audio"); // key: [track id, take id]
    };
    const db = await done(request);
    try { return await run(db); } finally { db.close(); }
  } catch {
    return fallback;
  }
}

/** Every [track id, take id] of a track: an array sorts after any string. */
const takesOf = (trackId: string) => IDBKeyRange.bound([trackId], [trackId, []]);

export const retakeStore: RetakeStore = {
  load: (trackId) => attempt(undefined, async (db) => {
    const tx = db.transaction(["workflows", "audio"]);
    const [workflow, keys, samples] = await Promise.all([
      done(tx.objectStore("workflows").get(trackId) as IDBRequest<string | undefined>),
      done(tx.objectStore("audio").getAllKeys(takesOf(trackId))),
      done(tx.objectStore("audio").getAll(takesOf(trackId)) as IDBRequest<Int16Array[]>),
    ]);
    return workflow === undefined ? undefined : { workflow, audio: new Map(keys.map((key, n) => [(key as [string, string])[1], samples[n]!])) };
  }),
  save: (trackId, workflow, added) => attempt(false, async (db) => {
    const tx = db.transaction(["workflows", "audio"], "readwrite");
    tx.objectStore("workflows").put(workflow, trackId);
    for (const [id, samples] of added) tx.objectStore("audio").put(samples, [trackId, id]);
    await finished(tx);
    return true;
  }),
  remove: (trackId) => attempt(undefined, async (db) => {
    const tx = db.transaction(["workflows", "audio"], "readwrite");
    tx.objectStore("workflows").delete(trackId);
    tx.objectStore("audio").delete(takesOf(trackId));
    await finished(tx);
  }),
};
