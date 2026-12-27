// Keeps a recording in progress in IndexedDB as it is made, a few seconds at a time, so a closed tab
// or a crash does not lose the take. A session is one recording; its chunks are 16-bit PCM in order.
// Every function fails soft (private browsing, a full disk): recording carries on in memory.

export interface RecordingSession {
  id: string;
  startedAt: string;
  sampleRate: number;
  /** Frames saved so far. */
  frames: number;
  /** The post being narrated, when the recording was started from one. */
  contentId?: string;
  postTitle?: string;
}

const DB = "audio-enhancer-recorder";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("sessions", { keyPath: "id" });
      request.result.createObjectStore("chunks"); // key: [session id, sequence number]
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export const done = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
export const finished = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error);
});

async function attempt<T>(fallback: T, run: (db: IDBDatabase) => Promise<T>): Promise<T> {
  try {
    const db = await open();
    try { return await run(db); } finally { db.close(); }
  } catch {
    return fallback;
  }
}

/** Saves the next chunk of a session and its new length. */
export function saveChunk(session: RecordingSession, sequence: number, pcm: ArrayBuffer): Promise<void> {
  return attempt(undefined, async (db) => {
    const tx = db.transaction(["sessions", "chunks"], "readwrite");
    tx.objectStore("chunks").put(pcm, [session.id, sequence]);
    tx.objectStore("sessions").put(session);
    await finished(tx);
  });
}

/** Recordings that were never uploaded or discarded, oldest first. Empty ones are not worth offering. */
export function listSessions(): Promise<RecordingSession[]> {
  return attempt([] as RecordingSession[], async (db) => {
    const all = await done(db.transaction("sessions").objectStore("sessions").getAll() as IDBRequest<RecordingSession[]>);
    return all.filter((s) => s.frames > 0).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  });
}

/** A session's PCM chunks, in order. */
export function loadChunks(id: string): Promise<ArrayBuffer[]> {
  return attempt([] as ArrayBuffer[], (db) =>
    done(db.transaction("chunks").objectStore("chunks").getAll(IDBKeyRange.bound([id, 0], [id, Infinity])) as IDBRequest<ArrayBuffer[]>));
}

export function deleteSession(id: string): Promise<void> {
  return attempt(undefined, async (db) => {
    const tx = db.transaction(["sessions", "chunks"], "readwrite");
    tx.objectStore("sessions").delete(id);
    tx.objectStore("chunks").delete(IDBKeyRange.bound([id, 0], [id, Infinity]));
    await finished(tx);
  });
}
