import { describe, expect, it } from "vitest";
import { TakeManager, type Take, type TakeManagerDeps } from "./takeManager";

/** An upload the test settles by hand, to control when it lands. */
function deferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = () => res(undefined);
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Deps with deterministic ids and the given upload. */
function makeDeps(upload: (take: Take) => Promise<void>): TakeManagerDeps {
  let n = 0;
  return { upload, createId: () => `take-${++n}` };
}

const okUpload = () => Promise.resolve();

describe("recording a take", () => {
  it("begins recording with a default name and no duration yet", () => {
    const m = new TakeManager(makeDeps(okUpload));
    const first = m.beginTake();
    const second = m.beginTake("Read the intro");
    expect(first.status).toBe("recording");
    expect(first.name).toBe("Take 1");
    expect(first.durationSeconds).toBe(0);
    expect(second.name).toBe("Read the intro");
    expect(m.list().map((t) => t.id)).toEqual([first.id, second.id]);
  });

  it("records another take after the first, and discards one", () => {
    const m = new TakeManager(makeDeps(okUpload));
    const first = m.beginTake();
    m.completeTake(first.id, { recordedDurationSeconds: 60, leadInSeconds: 4 });
    const second = m.beginTake();
    m.completeTake(second.id, { recordedDurationSeconds: 55, cueSeconds: 5 });
    expect(m.list().map((t) => t.name)).toEqual(["Take 1", "Take 2"]);
    expect(m.list().map((t) => t.durationSeconds)).toEqual([56, 50]);
    m.discard(first.id);
    expect(m.list().map((t) => t.name)).toEqual(["Take 2"]);
  });

  it("completes a take without its lead-in and cue audio", () => {
    const m = new TakeManager(makeDeps(okUpload));
    const take = m.beginTake("Read");
    m.completeTake(take.id, { recordedDurationSeconds: 100, leadInSeconds: 5, cueSeconds: 3, mimeType: "audio/wav" });
    expect(take.status).toBe("local");
    expect(take.durationSeconds).toBe(92);
    expect(take.trimStartSeconds).toBe(0);
    expect(take.trimEndSeconds).toBe(92);
    expect(take.mimeType).toBe("audio/wav");
  });

  it("defaults lead-in and cue to zero and never goes below zero", () => {
    const m = new TakeManager(makeDeps(okUpload));
    const a = m.beginTake();
    m.completeTake(a.id, { recordedDurationSeconds: 12.5 });
    expect(a.durationSeconds).toBe(12.5);
    expect(a.trimEndSeconds).toBe(12.5);
    const b = m.beginTake();
    m.completeTake(b.id, { recordedDurationSeconds: 4, leadInSeconds: 3, cueSeconds: 2 });
    expect(b.durationSeconds).toBe(0);
    expect(b.trimEndSeconds).toBe(0);
  });

  it("refuses to complete a take that is not recording, or an unknown id", () => {
    const m = new TakeManager(makeDeps(okUpload));
    const take = m.beginTake();
    m.completeTake(take.id, { recordedDurationSeconds: 10 });
    expect(() => m.completeTake(take.id, { recordedDurationSeconds: 10 })).toThrow(/not recording/);
    const other = m.beginTake();
    m.interruptTake(other.id);
    expect(() => m.completeTake(other.id, { recordedDurationSeconds: 10 })).toThrow(/not recording/);
    expect(() => m.completeTake("nope", { recordedDurationSeconds: 10 })).toThrow(/[Uu]nknown/);
  });

  it("interrupts a recording, which then can neither be selected nor uploaded", async () => {
    const m = new TakeManager(makeDeps(okUpload));
    const take = m.beginTake();
    m.interruptTake(take.id);
    expect(take.status).toBe("interrupted");
    expect(() => m.select(take.id)).toThrow(/cannot be selected/);
    await expect(m.uploadTake(take.id)).rejects.toThrow(/cannot be uploaded/);
    await expect(m.retryUpload(take.id)).rejects.toThrow(/cannot be uploaded/);
    expect(() => m.interruptTake(take.id)).toThrow(/not recording/);
    expect(() => m.interruptTake("nope")).toThrow(/[Uu]nknown/);
  });

  it("adds a take that was recorded elsewhere, ready to trim and upload", () => {
    const m = new TakeManager(makeDeps(okUpload));
    const take = m.addTake({ name: "Imported", durationSeconds: 42, mimeType: "audio/wav" });
    expect(take.status).toBe("local");
    expect(take.durationSeconds).toBe(42);
    expect(take.trimStartSeconds).toBe(0);
    expect(take.trimEndSeconds).toBe(42);
    expect(m.addTake({ durationSeconds: 7 }).name).toBe("Take 1");
  });
});

describe("listing and selection", () => {
  it("lists takes in order and selects among the finished ones", () => {
    const m = new TakeManager(makeDeps(okUpload));
    const a = m.addTake({ name: "A", durationSeconds: 10 });
    const b = m.addTake({ name: "B", durationSeconds: 20 });
    expect(m.list().map((t) => t.name)).toEqual(["A", "B"]);
    expect(m.selected()).toBeUndefined();
    m.select(a.id);
    expect(m.selected()?.id).toBe(a.id);
    m.select(b.id);
    expect(m.selected()?.id).toBe(b.id);
  });

  it("does not select a recording take or an unknown id", () => {
    const m = new TakeManager(makeDeps(okUpload));
    const recording = m.beginTake();
    expect(() => m.select(recording.id)).toThrow(/cannot be selected/);
    expect(() => m.select("nope")).toThrow(/[Uu]nknown/);
    expect(m.selected()).toBeUndefined();
  });

  it("renames a take and trims it inside its duration", () => {
    const m = new TakeManager(makeDeps(okUpload));
    const take = m.addTake({ name: "A", durationSeconds: 10 });
    m.rename(take.id, "Better");
    expect(take.name).toBe("Better");
    m.setTrim(take.id, 2, 8);
    expect(take.trimStartSeconds).toBe(2);
    expect(take.trimEndSeconds).toBe(8);
    expect(() => m.rename("nope", "x")).toThrow(/[Uu]nknown/);
    expect(() => m.setTrim("nope", 0, 1)).toThrow(/[Uu]nknown/);
  });

  it("clamps the trim window to [0, duration] and swaps a reversed window", () => {
    const m = new TakeManager(makeDeps(okUpload));
    const take = m.addTake({ durationSeconds: 10 });
    m.setTrim(take.id, -5, 99);
    expect([take.trimStartSeconds, take.trimEndSeconds]).toEqual([0, 10]);
    m.setTrim(take.id, 8, 3);
    expect([take.trimStartSeconds, take.trimEndSeconds]).toEqual([3, 8]);
    m.setTrim(take.id, Number.NaN, Number.POSITIVE_INFINITY);
    expect([take.trimStartSeconds, take.trimEndSeconds]).toEqual([0, 10]);
  });

  it("discards a take and clears the selection when it was selected", () => {
    const m = new TakeManager(makeDeps(okUpload));
    const a = m.addTake({ name: "A", durationSeconds: 10 });
    const b = m.addTake({ name: "B", durationSeconds: 20 });
    m.select(a.id);
    m.discard(a.id);
    expect(m.list().map((t) => t.id)).toEqual([b.id]);
    expect(m.selected()).toBeUndefined();
    m.select(b.id);
    m.discard(b.id);
    expect(m.list()).toEqual([]);
    expect(m.selected()).toBeUndefined();
    expect(() => m.discard("nope")).toThrow(/[Uu]nknown/);
  });
});

describe("uploading", () => {
  it("uploads a local take and resolves with it uploaded", async () => {
    const uploaded: Take[] = [];
    const m = new TakeManager(
      makeDeps(async (take) => {
        uploaded.push(take);
      }),
    );
    const take = m.addTake({ name: "A", durationSeconds: 10 });
    const result = await m.uploadTake(take.id);
    expect(result.status).toBe("uploaded");
    expect(take.status).toBe("uploaded");
    expect(uploaded.map((t) => t.id)).toEqual([take.id]);
    // The take passed to upload is the live take, so it shows the outcome too.
    expect(uploaded[0]?.status).toBe("uploaded");
  });

  it("rejects an unknown id and a take that is still recording", async () => {
    const m = new TakeManager(makeDeps(okUpload));
    const recording = m.beginTake();
    await expect(m.uploadTake("nope")).rejects.toThrow(/[Uu]nknown/);
    await expect(m.retryUpload("nope")).rejects.toThrow(/[Uu]nknown/);
    await expect(m.uploadTake(recording.id)).rejects.toThrow(/cannot be uploaded/);
    await expect(m.retryUpload(recording.id)).rejects.toThrow(/cannot be uploaded/);
  });

  it("marks a failed upload with its error and resolves with the take", async () => {
    const m = new TakeManager(
      makeDeps(async () => {
        throw new Error("network down");
      }),
    );
    const take = m.addTake({ durationSeconds: 10 });
    const result = await m.uploadTake(take.id);
    expect(result.status).toBe("failed");
    expect(take.status).toBe("failed");
    expect(take.error).toBe("network down");
  });

  it("uploads once when called twice, and never re-uploads on its own", async () => {
    let calls = 0;
    const d = deferred();
    const m = new TakeManager(
      makeDeps(() => {
        calls += 1;
        return d.promise;
      }),
    );
    const take = m.addTake({ durationSeconds: 10 });
    const first = m.uploadTake(take.id);
    const second = m.uploadTake(take.id);
    expect(second).toBe(first);
    d.resolve();
    await first;
    expect(calls).toBe(1);
    expect(take.status).toBe("uploaded");
    await m.uploadTake(take.id);
    expect(calls).toBe(1);
  });

  it("re-uploads a failed take only when asked to retry", async () => {
    let calls = 0;
    let fail = true;
    const m = new TakeManager(
      makeDeps(async () => {
        calls += 1;
        if (fail) throw new Error("boom");
      }),
    );
    const take = m.addTake({ durationSeconds: 10 });
    await m.uploadTake(take.id);
    expect(take.status).toBe("failed");
    expect(calls).toBe(1);
    await m.uploadTake(take.id);
    expect(calls).toBe(1);
    expect(take.status).toBe("failed");
    fail = false;
    const retried = await m.retryUpload(take.id);
    expect(calls).toBe(2);
    expect(retried.status).toBe("uploaded");
    expect(take.error).toBeUndefined();
  });
});

describe("uploads that finish late", () => {
  it("updates only its own take and never moves the selection", async () => {
    const d = deferred();
    const m = new TakeManager(makeDeps(() => d.promise));
    const a = m.addTake({ name: "A", durationSeconds: 10 });
    const b = m.addTake({ name: "B", durationSeconds: 20 });
    m.select(a.id);
    const pending = m.uploadTake(a.id);
    m.select(b.id);
    d.resolve();
    await pending;
    expect(a.status).toBe("uploaded");
    expect(b.status).toBe("local");
    expect(m.selected()?.id).toBe(b.id);
  });

  it("lands a late failure only on its own take", async () => {
    const d = deferred();
    const m = new TakeManager(makeDeps(() => d.promise));
    const a = m.addTake({ name: "A", durationSeconds: 10 });
    const b = m.addTake({ name: "B", durationSeconds: 20 });
    m.select(b.id);
    const pending = m.uploadTake(a.id);
    d.reject(new Error("boom"));
    await pending;
    expect(a.status).toBe("failed");
    expect(a.error).toBe("boom");
    expect(b.status).toBe("local");
    expect(b.error).toBeUndefined();
    expect(m.selected()?.id).toBe(b.id);
  });

  it("does not undo a discard when the upload finishes", async () => {
    const d = deferred();
    const m = new TakeManager(makeDeps(() => d.promise));
    const a = m.addTake({ name: "A", durationSeconds: 10 });
    const b = m.addTake({ name: "B", durationSeconds: 20 });
    m.select(b.id);
    const pending = m.uploadTake(a.id);
    m.discard(a.id);
    d.resolve();
    await pending;
    expect(m.list().map((t) => t.id)).toEqual([b.id]);
    expect(m.selected()?.id).toBe(b.id);
  });

  it("does not undo a discard when the upload fails", async () => {
    const d = deferred();
    const m = new TakeManager(makeDeps(() => d.promise));
    const a = m.addTake({ name: "A", durationSeconds: 10 });
    const pending = m.uploadTake(a.id);
    m.discard(a.id);
    d.reject(new Error("boom"));
    await pending;
    expect(m.list()).toEqual([]);
    expect(m.selected()).toBeUndefined();
  });
});

describe("reload", () => {
  it("restores takes, selection and trims", async () => {
    const m = new TakeManager(
      makeDeps(async (take) => {
        if (take.name === "A") throw new Error("no space left");
      }),
    );
    const a = m.addTake({ name: "A", durationSeconds: 10, mimeType: "audio/wav" });
    const b = m.beginTake("B");
    m.completeTake(b.id, { recordedDurationSeconds: 30, leadInSeconds: 2, cueSeconds: 1 });
    m.setTrim(a.id, 1, 9);
    m.setTrim(b.id, 0, 20);
    await m.uploadTake(a.id);
    await m.uploadTake(b.id);
    m.select(a.id);

    const restored = TakeManager.deserialize(m.serialize(), makeDeps(okUpload));
    expect(restored.list()).toEqual(m.list());
    expect(restored.selected()?.id).toBe(a.id);
    expect(restored.list().map((t) => t.status)).toEqual(["failed", "uploaded"]);
    expect(restored.list()[0]?.error).toBe("no space left");
    expect(restored.list()[0]?.trimStartSeconds).toBe(1);
    expect(restored.list()[0]?.trimEndSeconds).toBe(9);
    expect(restored.list()[1]?.durationSeconds).toBe(27);
  });

  it("restores a take that was uploading as failed, never uploaded", async () => {
    const d = deferred();
    const m = new TakeManager(makeDeps(() => d.promise));
    const take = m.addTake({ name: "A", durationSeconds: 10 });
    const pending = m.uploadTake(take.id);
    expect(take.status).toBe("uploading");

    const restored = TakeManager.deserialize(m.serialize(), makeDeps(okUpload));
    expect(restored.list()[0]?.status).toBe("failed");
    // Serializing did not touch the live manager.
    expect(take.status).toBe("uploading");
    d.resolve();
    await pending;
    expect(take.status).toBe("uploaded");

    const retried = await restored.retryUpload(restored.list()[0]!.id);
    expect(retried.status).toBe("uploaded");
  });

  it("restores a take that was recording as interrupted", () => {
    const m = new TakeManager(makeDeps(okUpload));
    const take = m.beginTake("A");
    const restored = TakeManager.deserialize(m.serialize(), makeDeps(okUpload));
    expect(restored.list()[0]?.status).toBe("interrupted");
    expect(take.status).toBe("recording");
    expect(() => restored.select(restored.list()[0]!.id)).toThrow(/cannot be selected/);
  });

  it("maps uploading and recording statuses in JSON it is given", () => {
    const json = JSON.stringify({
      takes: [
        { id: "t1", name: "A", status: "uploading", durationSeconds: 5, trimStartSeconds: 0, trimEndSeconds: 5 },
        { id: "t2", name: "B", status: "recording", durationSeconds: 0, trimStartSeconds: 0, trimEndSeconds: 0 },
      ],
      selectedId: "t1",
    });
    const m = TakeManager.deserialize(json, makeDeps(okUpload));
    expect(m.list().map((t) => t.status)).toEqual(["failed", "interrupted"]);
    expect(m.selected()?.id).toBe("t1");
  });

  it("drops a selection that points at a take that cannot be selected", () => {
    const json = JSON.stringify({
      takes: [{ id: "t2", name: "B", status: "recording", durationSeconds: 0, trimStartSeconds: 0, trimEndSeconds: 0 }],
      selectedId: "t2",
    });
    const m = TakeManager.deserialize(json, makeDeps(okUpload));
    expect(m.selected()).toBeUndefined();
  });

  it("refuses JSON that is not parseable", () => {
    expect(() => TakeManager.deserialize("not json", makeDeps(okUpload))).toThrow();
  });
});

describe("ids and names", () => {
  it("generates unique ids when no createId is given", () => {
    const m = new TakeManager({ upload: okUpload });
    const ids = new Set([m.addTake({ durationSeconds: 1 }).id, m.addTake({ durationSeconds: 1 }).id, m.beginTake().id]);
    expect(ids.size).toBe(3);
  });

  it("uses the given createId and keeps ids unique if it repeats", () => {
    const m = new TakeManager({ upload: okUpload, createId: () => "same" });
    const a = m.addTake({ durationSeconds: 1 });
    const b = m.addTake({ durationSeconds: 1 });
    expect(a.id).toBe("same");
    expect(b.id).toBe("same-2");
    expect(m.list().map((t) => t.id)).toEqual(["same", "same-2"]);
  });
});
