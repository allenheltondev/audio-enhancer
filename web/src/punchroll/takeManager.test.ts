import { describe, expect, it } from "vitest";
import { TakeManager } from "./takeManager";

const deferred = () => {
  let resolve!: () => void, reject!: (e: Error) => void;
  const promise = new Promise<void>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};
const make = (upload = async () => {}) => {
  let n = 0;
  return new TakeManager({ upload, createId: () => `t${++n}` });
};

describe("TakeManager", () => {
  it("excludes lead-in and cue from duration and trim", () => {
    const m = make();
    const t = m.beginTake("Intro");
    expect(m.list()[0]!.status).toBe("recording");
    const done = m.completeTake(t.id, { recordedDurationSeconds: 20, leadInSeconds: 3, cueSeconds: 2, mimeType: "audio/webm" });
    expect(done).toMatchObject({ name: "Intro", status: "local", durationSeconds: 15, trimStartSeconds: 0, trimEndSeconds: 15 });
    expect(m.selected()?.id).toBe(t.id);
  });

  it("clamps trims and renames", () => {
    const m = make();
    const t = m.addTake({ durationSeconds: 10 });
    expect(m.setTrim(t.id, -5, 99)).toMatchObject({ trimStartSeconds: 0, trimEndSeconds: 10 });
    expect(m.setTrim(t.id, 4, 2)).toMatchObject({ trimStartSeconds: 4, trimEndSeconds: 4 });
    expect(m.rename(t.id, "Best").name).toBe("Best");
  });

  it("blocks recording/interrupted takes and unknown ids", async () => {
    const m = make();
    const t = m.beginTake();
    expect(() => m.select(t.id)).toThrow();
    await expect(m.uploadTake(t.id)).rejects.toThrow();
    m.interruptTake(t.id);
    expect(m.list()[0]!.status).toBe("interrupted");
    expect(() => m.select(t.id)).toThrow();
    await expect(m.uploadTake(t.id)).rejects.toThrow();
    expect(() => m.select("nope")).toThrow();
    expect(() => m.discard("nope")).toThrow();
    await expect(m.retryUpload("nope")).rejects.toThrow();
  });

  it("fails, retries, and uploads once for double calls", async () => {
    let calls = 0, fail = true;
    const m = make(async () => {
      calls++;
      if (fail) throw new Error("boom");
    });
    const t = m.addTake({ durationSeconds: 5 });
    expect(await m.uploadTake(t.id)).toMatchObject({ status: "failed", error: "boom" });
    fail = false;
    const [a, b] = await Promise.all([m.retryUpload(t.id), m.uploadTake(t.id)]);
    expect(a.status).toBe("uploaded");
    expect(b.status).toBe("uploaded");
    expect(calls).toBe(2);
    await m.uploadTake(t.id);
    expect(calls).toBe(2);
  });

  it("late upload does not change selection or resurrect discarded takes", async () => {
    const d1 = deferred(), d2 = deferred();
    const queue = [d1, d2];
    const m = make(() => queue.shift()!.promise);
    const a = m.addTake({ durationSeconds: 1 });
    const b = m.addTake({ durationSeconds: 2 });
    const p1 = m.uploadTake(a.id);
    const p2 = m.uploadTake(b.id);
    m.select(b.id);
    d1.resolve();
    await p1;
    expect(m.selected()?.id).toBe(b.id);
    expect(m.list().find((t) => t.id === a.id)?.status).toBe("uploaded");
    m.discard(b.id);
    d2.resolve();
    await p2;
    expect(m.list().map((t) => t.id)).toEqual([a.id]);
    expect(m.selected()?.id).toBe(a.id);
  });

  it("restores after reload without claiming unfinished uploads", async () => {
    const d = deferred();
    const m = make(() => d.promise);
    const a = m.addTake({ durationSeconds: 8 });
    const b = m.addTake({ durationSeconds: 9 });
    const r = m.beginTake();
    m.setTrim(a.id, 1, 6);
    m.select(a.id);
    void m.uploadTake(b.id);
    const r2 = TakeManager.deserialize(m.serialize(), { upload: async () => {} });
    const byId = Object.fromEntries(r2.list().map((t) => [t.id, t]));
    expect(byId[a.id]).toMatchObject({ status: "local", trimStartSeconds: 1, trimEndSeconds: 6 });
    expect(byId[b.id]!.status).toBe("failed");
    expect(byId[r.id]!.status).toBe("interrupted");
    expect(r2.selected()?.id).toBe(a.id);
    expect((await r2.retryUpload(b.id)).status).toBe("uploaded");
    d.resolve();
  });
});
