// Keeps the retake of a recording in IndexedDB, so a reload or a closed tab loses no take: the workflow as
// RetakeWorkflow.serialize() wrote it, and the WAV file of every take. There is one retake per recording.
//
// Like recorder/store.ts every function fails soft (private browsing, a full disk): the page carries on in
// memory, and says so when the takes are not saved.
import { done, finished } from "../recorder/store";

export interface TakeAudio { id: string; wav: ArrayBuffer }
export interface SavedRetake { workflow: string; audio: TakeAudio[] }

const DB = "audio-enhancer-retakes";

function open(): Promise<IDBDatabase> {
  const request = indexedDB.open(DB, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore("workflows"); // key: track id
    request.result.createObjectStore("audio"); // key: [track id, take id]
  };
  return done(request);
}

async function attempt<T>(run: (db: IDBDatabase) => Promise<T>): Promise<T | undefined> {
  try {
    const db = await open();
    try { return await run(db); } finally { db.close(); }
  } catch {
    return undefined;
  }
}

/** Every take of a recording: a list sorts after any text, so this ends behind the last take id. */
const takesOf = (trackId: string) => IDBKeyRange.bound([trackId], [trackId, []]);

/** Saves a retake as it stands, with the audio of the takes given. All of it or nothing; returns whether it is saved. */
export async function saveRetake(trackId: string, workflow: string, audio: readonly TakeAudio[]): Promise<boolean> {
  const saved = await attempt(async (db) => {
    const tx = db.transaction(["workflows", "audio"], "readwrite");
    tx.objectStore("workflows").put(workflow, trackId);
    for (const take of audio) tx.objectStore("audio").put(take, [trackId, take.id]);
    await finished(tx);
    return true;
  });
  return saved ?? false;
}

export function loadRetake(trackId: string): Promise<SavedRetake | undefined> {
  return attempt(async (db) => {
    const tx = db.transaction(["workflows", "audio"]);
    const [workflow, audio] = await Promise.all([
      done(tx.objectStore("workflows").get(trackId) as IDBRequest<string | undefined>),
      done(tx.objectStore("audio").getAll(takesOf(trackId)) as IDBRequest<TakeAudio[]>),
    ]);
    return workflow === undefined ? undefined : { workflow, audio };
  });
}

export async function deleteRetake(trackId: string): Promise<void> {
  await attempt(async (db) => {
    const tx = db.transaction(["workflows", "audio"], "readwrite");
    tx.objectStore("workflows").delete(trackId);
    tx.objectStore("audio").delete(takesOf(trackId));
    await finished(tx);
  });
}
