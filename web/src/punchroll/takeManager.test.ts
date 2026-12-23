import { describe, expect, it, vi } from "vitest";
import { TakeManager } from "./takeManager";

const deferred = () => {
  let resolve!: () => void, reject!: (e: Error) => void;
  const promise = new Promise<void>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};
const make = (upload = vi.fn().mockResolvedValue(undefined)) => ({ m: new TakeManager({ upload }), upload });

describe("TakeManager", () => {
  it("excludes lead-in and cue from duration and trim", () => {
    const { m } = make();
    const t = m.beginTake("Intro");
    const c = m.completeTake(t.id, { recordedDurationSeconds: 20, leadInSeconds: 3, cueSeconds: 2, mimeType: "audio/webm" });
    expect(c).toMatchObject({ status: "local", durationSeconds: 15, trimStartSeconds: 0, trimEndSeconds: 15, name: "Intro" });
  });

  it("clamps trim", () => {
    const { m } = make();
    const t = m.addTake({ durationSeconds: 10 });
    expect(m.setTrim(t.id, -5, 99)).toMatchObject({ trimStartSeconds: 0, trimEndSeconds: 10 });
    expect(m.setTrim(t.id, 4, 2)).toMatchObject({ trimStartSeconds: 4, trimEndSeconds: 4 });
  });

  it("rejects selecting/uploading recording and interrupted takes", async () => {
    const { m, upload } = make();
    const t = m.beginTake();
    expect(() => m.select(t.id)).toThrow();
    await expect(m.uploadTake(t.id)).rejects.toThrow();
    m.interruptTake(t.id);
    expect(() => m.select(t.id)).toThrow();
    await expect(m.uploadTake(t.id)).rejects.toThrow();
    expect(upload).not.toHaveBeenCalled();
  });

  it("throws on unknown ids", async () => {
    const { m } = make();
    expect(() => m.select("x")).toThrow();
    expect(() => m.rename("x", "a")).toThrow();
    expect(() => m.setTrim("x", 0, 1)).toThrow();
    expect(() => m.discard("x")).toThrow();
    expect(() => m.completeTake("x", { recordedDurationSeconds: 1 })).toThrow();
    expect(() => m.interruptTake("x")).toThrow();
    await expect(m.uploadTake("x")).rejects.toThrow();
    await expect(m.retryUpload("x")).rejects.toThrow();
  });

  it("fails, retries, and uploads once", async () => {
    const upload = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const { m } = make(upload);
    const t = m.addTake({ durationSeconds: 5 });
    expect(await m.uploadTake(t.id)).toMatchObject({ status: "failed", error: "boom" });
    const [a, b] = [m.retryUpload(t.id), m.retryUpload(t.id)];
    expect((await a).status).toBe("uploaded");
    await b;
    await m.uploadTake(t.id);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(m.list()[0]?.error).toBeUndefined();
  });

  it("late completion does not change selection or resurrect discarded takes", async () => {
    const d = deferred();
    const { m } = make(vi.fn().mockReturnValue(d.promise));
    const a = m.addTake({ durationSeconds: 5 });
    const b = m.addTake({ durationSeconds: 5 });
    const p = m.uploadTake(a.id);
    m.select(b.id);
    d.resolve();
    await p;
    expect(m.selected()?.id).toBe(b.id);
    expect(m.list().find((t) => t.id === a.id)?.status).toBe("uploaded");

    const d2 = deferred();
    const m2 = new TakeManager({ upload: () => d2.promise });
    const c = m2.addTake({ durationSeconds: 1 });
    const p2 = m2.uploadTake(c.id);
    m2.discard(c.id);
    d2.resolve();
    await p2;
    expect(m2.list()).toEqual([]);
    expect(m2.selected()).toBeUndefined();
  });

  it("restores after reload without claiming uploaded", async () => {
    const d = deferred();
    const m = new TakeManager({ upload: () => d.promise });
    const a = m.addTake({ name: "A", durationSeconds: 10 });
    const b = m.addTake({ durationSeconds: 10 });
    const r = m.beginTake();
    m.setTrim(a.id, 1, 8);
    m.select(b.id);
    void m.uploadTake(b.id);
    const n = TakeManager.deserialize(m.serialize(), { upload: async () => {} });
    const byId = Object.fromEntries(n.list().map((t) => [t.id, t]));
    expect(byId[a.id]).toMatchObject({ name: "A", trimStartSeconds: 1, trimEndSeconds: 8, status: "local" });
    expect(byId[b.id]?.status).toBe("failed");
    expect(byId[r.id]?.status).toBe("interrupted");
    expect(n.selected()?.id).toBe(b.id);
    expect((await n.retryUpload(b.id)).status).toBe("uploaded");
    const t = n.beginTake();
    expect(t.id).not.toBe(a.id);
  });

  it("uses createId and discards selection", () => {
    let i = 0;
    const m = new TakeManager({ upload: async () => {}, createId: () => `id${++i}` });
    const t = m.addTake({ durationSeconds: 1 });
    expect(t.id).toBe("id1");
    m.discard(t.id);
    expect(m.list()).toEqual([]);
  });
});
