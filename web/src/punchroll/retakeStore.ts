// Keeps a retake in this browser's IndexedDB, so a reload loses nothing: the workflow as
// RetakeWorkflow.serialize() wrote it, and the WAV of each take. There is one retake per recording.
// Unlike the recorder's store, these reject when they fail, for the page to say so.
import { done, finished } from "../recorder/store";

export interface SavedRetake {
  workflow: string;
  /** Each take's WAV, by the take's id. */
  takes: Map<string, ArrayBuffer>;
}

const DB = "audio-enhancer-retakes";

async function inDb<T>(run: (db: IDBDatabase) => Promise<T>): Promise<T> {
  const request = indexedDB.open(DB, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore("workflows"); // key: the track id
    request.result.createObjectStore("takes"); // key: [track id, take id]
  };
  const db = await done(request);
  try { return await run(db); } finally { db.close(); }
}

/** Every take of a track: an array sorts after any string. */
const takesOf = (trackId: string) => IDBKeyRange.bound([trackId], [trackId, []]);
const idsOf = async (takes: IDBObjectStore, trackId: string) => (await done(takes.getAllKeys(takesOf(trackId)))).map((key) => (key as [string, string])[1]);

/** Saves the workflow, and the audio of the takes that are not saved yet: a take's audio never changes. */
export function saveRetake(trackId: string, { workflow, takes }: SavedRetake): Promise<void> {
  return inDb(async (db) => {
    const tx = db.transaction(["workflows", "takes"], "readwrite");
    tx.objectStore("workflows").put(workflow, trackId);
    const saved = await idsOf(tx.objectStore("takes"), trackId);
    for (const [id, wav] of takes) if (!saved.includes(id)) tx.objectStore("takes").put(wav, [trackId, id]);
    await finished(tx);
  });
}

export function loadRetake(trackId: string): Promise<SavedRetake | undefined> {
  return inDb(async (db) => {
    const tx = db.transaction(["workflows", "takes"]);
    const [workflow, ids, audio] = await Promise.all([
      done(tx.objectStore("workflows").get(trackId) as IDBRequest<string | undefined>),
      idsOf(tx.objectStore("takes"), trackId),
      done(tx.objectStore("takes").getAll(takesOf(trackId)) as IDBRequest<ArrayBuffer[]>),
    ]);
    return workflow === undefined ? undefined : { workflow, takes: new Map(ids.map((id, i) => [id, audio[i]!])) };
  });
}

export function clearRetake(trackId: string): Promise<void> {
  return inDb((db) => {
    const tx = db.transaction(["workflows", "takes"], "readwrite");
    tx.objectStore("workflows").delete(trackId);
    tx.objectStore("takes").delete(takesOf(trackId));
    return finished(tx);
  });
}
