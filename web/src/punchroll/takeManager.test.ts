import { describe, expect, it } from "vitest";
import { TakeManager } from "./takeManager";

const make = (upload: (t: any) => Promise<void> = async () => {}) => {
  let n = 0;
  return new TakeManager({ upload, createId: () => `t${++n}` });
};
const deferred = () => {
  let resolve!: () => void, reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

describe("TakeManager", () => {
  it("excludes lead-in and cue from duration and trim", () => {
    const m = make();
    const t = m.beginTake();
    expect(t.name).toBe("Take 1");
    const done = m.completeTake(t.id, { recordedDurationSeconds: 20, leadInSeconds: 3, cueSeconds: 2, mimeType: "audio/webm" });
    expect(done).toMatchObject({ status: "local", durationSeconds: 15, trimStartSeconds: 0, trimEndSeconds: 15, mimeType: "audio/webm" });
  });

  it("clamps trim and rejects unknown ids", () => {
    const m = make();
    const t = m.addTake({ durationSeconds: 10 });
    expect(m.setTrim(t.id, -5, 99)).toMatchObject({ trimStartSeconds: 0, trimEndSeconds: 10 });
    expect(m.setTrim(t.id, 6, 2)).toMatchObject({ trimStartSeconds: 6, trimEndSeconds: 6 });
    expect(() => m.select("nope")).toThrow();
    expect(() => m.discard("nope")).toThrow();
    expect(() => m.rename("nope", "x")).toThrow();
  });

  it("blocks selecting and uploading recording or interrupted takes", async () => {
    const m = make();
    const a = m.beginTake();
    expect(() => m.select(a.id)).toThrow();
    await expect(m.uploadTake(a.id)).rejects.toThrow();
    m.interruptTake(a.id);
    expect(() => m.select(a.id)).toThrow();
    await expect(m.uploadTake(a.id)).rejects.toThrow();
  });

  it("uploads once, fails, and retries", async () => {
    let calls = 0;
    let fail = true;
    const m = make(async () => {
      calls++;
      if (fail) throw new Error("boom");
    });
    const t = m.addTake({ durationSeconds: 4 });
    const [x, y] = await Promise.all([m.uploadTake(t.id), m.uploadTake(t.id)]);
    expect(calls).toBe(1);
    expect(x).toMatchObject({ status: "failed", error: "boom" });
    expect(y.status).toBe("failed");
    fail = false;
    expect((await m.retryUpload(t.id)).status).toBe("uploaded");
    expect(m.list()[0]?.error).toBeUndefined();
    await m.uploadTake(t.id);
    expect(calls).toBe(2);
  });

  it("late upload does not change selection or revive a discarded take", async () => {
    const d1 = deferred();
    const d2 = deferred();
    const queue = [d1, d2];
    const m = make(() => queue.shift()!.promise);
    const a = m.addTake({ durationSeconds: 1 });
    const b = m.addTake({ durationSeconds: 1 });
    m.select(a.id);
    const pa = m.uploadTake(a.id);
    const pb = m.uploadTake(b.id);
    m.select(b.id);
    d1.resolve();
    await pa;
    expect(m.selected()?.id).toBe(b.id);
    expect(m.list().find((t) => t.id === a.id)?.status).toBe("uploaded");
    m.discard(b.id);
    d2.resolve();
    await pb;
    expect(m.list().map((t) => t.id)).toEqual([a.id]);
    expect(m.selected()).toBeUndefined();
  });

  it("restores after reload without trusting in-flight state", async () => {
    const d = deferred();
    const m = make(() => d.promise);
    const a = m.addTake({ name: "Intro", durationSeconds: 10 });
    const b = m.addTake({ durationSeconds: 5 });
    const c = m.beginTake();
    m.setTrim(a.id, 1, 8);
    m.select(a.id);
    void m.uploadTake(b.id);
    const copy = TakeManager.deserialize(m.serialize(), { upload: async () => {} });
    const list = copy.list();
    expect(list.find((t) => t.id === a.id)).toMatchObject({ name: "Intro", trimStartSeconds: 1, trimEndSeconds: 8, status: "local" });
    expect(list.find((t) => t.id === b.id)?.status).toBe("failed");
    expect(list.find((t) => t.id === c.id)?.status).toBe("interrupted");
    expect(copy.selected()?.id).toBe(a.id);
    expect((await copy.retryUpload(b.id)).status).toBe("uploaded");
    expect(() => TakeManager.deserialize("{", { upload: async () => {} })).toThrow();
  });
});
