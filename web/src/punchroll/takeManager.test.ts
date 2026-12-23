import { describe, expect, it } from "vitest";
import { TakeManager, type Take } from "./takeManager";

/** An upload that settles only when the test says so. */
function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A manager with deterministic ids and the given upload behavior. */
function makeManager(upload: (take: Take) => Promise<void> = async () => {}) {
  let ids = 0;
  return new TakeManager({ upload, createId: () => `take-${++ids}` });
}

describe("beginTake", () => {
  it("starts a recording take with the injected id and a default name", () => {
    const tm = makeManager();
    const take = tm.beginTake();
    expect(take.id).toBe("take-1");
    expect(take.name).toBe("Take 1");
    expect(take.status).toBe("recording");
    expect(take.durationSeconds).toBe(0);
    expect(tm.list().map((t) => t.id)).toEqual(["take-1"]);
  });

  it("uses the given name and numbers the default names", () => {
    const tm = makeManager();
    expect(tm.beginTake("Verse").name).toBe("Verse");
    expect(tm.beginTake().name).toBe("Take 2");
  });

  it("does not select the new take", () => {
    const tm = makeManager();
    tm.beginTake();
    expect(tm.selected()).toBeUndefined();
  });
});

describe("completeTake", () => {
  it("excludes lead-in and cue from the duration and the default trim", () => {
    const tm = makeManager();
    const take = tm.beginTake("A");
    tm.completeTake(take.id, { recordedDurationSeconds: 100, leadInSeconds: 5, cueSeconds: 3, mimeType: "audio/wav" });
    const done = tm.list()[0]!;
    expect(done.status).toBe("local");
    expect(done.durationSeconds).toBe(92);
    expect(done.trimStartSeconds).toBe(0);
    expect(done.trimEndSeconds).toBe(92);
    expect(done.mimeType).toBe("audio/wav");
  });

  it("defaults lead-in and cue to zero", () => {
    const tm = makeManager();
    const take = tm.beginTake();
    tm.completeTake(take.id, { recordedDurationSeconds: 12 });
    expect(tm.list()[0]!.durationSeconds).toBe(12);
    expect(tm.list()[0]!.trimEndSeconds).toBe(12);
  });

  it("never goes below zero when lead-in and cue exceed the recording", () => {
    const tm = makeManager();
    const take = tm.beginTake();
    tm.completeTake(take.id, { recordedDurationSeconds: 4, leadInSeconds: 5, cueSeconds: 2 });
    expect(tm.list()[0]!.durationSeconds).toBe(0);
    expect(tm.list()[0]!.trimEndSeconds).toBe(0);
  });

  it("throws for an unknown id and for a take that is not recording", () => {
    const tm = makeManager();
    expect(() => tm.completeTake("nope", { recordedDurationSeconds: 1 })).toThrow(/unknown take/i);
    const take = tm.addTake({ durationSeconds: 5 });
    expect(() => tm.completeTake(take.id, { recordedDurationSeconds: 1 })).toThrow(/not recording/i);
  });
});

describe("interruptTake", () => {
  it("marks a recording take interrupted", () => {
    const tm = makeManager();
    const take = tm.beginTake();
    tm.interruptTake(take.id);
    expect(tm.list()[0]!.status).toBe("interrupted");
  });

  it("throws for an unknown id and for a take that is not recording", () => {
    const tm = makeManager();
    expect(() => tm.interruptTake("nope")).toThrow(/unknown take/i);
    const take = tm.addTake({ durationSeconds: 5 });
    expect(() => tm.interruptTake(take.id)).toThrow(/not recording/i);
  });
});

describe("addTake", () => {
  it("adds a local take with the given duration and the whole take trimmed in", () => {
    const tm = makeManager();
    const take = tm.addTake({ name: "Imported", durationSeconds: 30, mimeType: "audio/mpeg" });
    expect(take.status).toBe("local");
    expect(take.durationSeconds).toBe(30);
    expect(take.trimStartSeconds).toBe(0);
    expect(take.trimEndSeconds).toBe(30);
    expect(take.mimeType).toBe("audio/mpeg");
  });

  it("names the take when no name is given", () => {
    const tm = makeManager();
    expect(tm.addTake({ durationSeconds: 1 }).name).toBe("Take 1");
  });

  it("supports recording another take after the first", () => {
    const tm = makeManager();
    const first = tm.beginTake("One");
    tm.completeTake(first.id, { recordedDurationSeconds: 12 });
    const second = tm.beginTake("Two");
    tm.completeTake(second.id, { recordedDurationSeconds: 15, leadInSeconds: 3 });
    expect(tm.list().map((t) => [t.name, t.status, t.durationSeconds])).toEqual([
      ["One", "local", 12],
      ["Two", "local", 12],
    ]);
  });
});

describe("select and selected", () => {
  it("selects a local take", () => {
    const tm = makeManager();
    const a = tm.addTake({ name: "A", durationSeconds: 10 });
    const b = tm.addTake({ name: "B", durationSeconds: 20 });
    expect(tm.selected()).toBeUndefined();
    tm.select(a.id);
    expect(tm.selected()!.id).toBe(a.id);
    tm.select(b.id);
    expect(tm.selected()!.id).toBe(b.id);
  });

  it("throws for an unknown id", () => {
    const tm = makeManager();
    expect(() => tm.select("nope")).toThrow(/unknown take/i);
  });

  it("refuses recording and interrupted takes", () => {
    const tm = makeManager();
    const recording = tm.beginTake();
    expect(() => tm.select(recording.id)).toThrow(/cannot be selected/);
    tm.interruptTake(recording.id);
    expect(() => tm.select(recording.id)).toThrow(/cannot be selected/);
    expect(tm.selected()).toBeUndefined();
  });
});

describe("rename", () => {
  it("renames a take and throws for an unknown id", () => {
    const tm = makeManager();
    const take = tm.addTake({ name: "A", durationSeconds: 10 });
    tm.rename(take.id, "Chorus");
    expect(tm.list()[0]!.name).toBe("Chorus");
    expect(() => tm.rename("nope", "x")).toThrow(/unknown take/i);
  });
});

describe("setTrim", () => {
  it("sets the window inside the duration", () => {
    const tm = makeManager();
    const take = tm.addTake({ durationSeconds: 10 });
    tm.setTrim(take.id, 2, 8);
    expect(tm.list()[0]!.trimStartSeconds).toBe(2);
    expect(tm.list()[0]!.trimEndSeconds).toBe(8);
  });

  it("clamps to [0, duration]", () => {
    const tm = makeManager();
    const take = tm.addTake({ durationSeconds: 10 });
    tm.setTrim(take.id, -5, 100);
    expect(tm.list()[0]!.trimStartSeconds).toBe(0);
    expect(tm.list()[0]!.trimEndSeconds).toBe(10);
  });

  it("keeps the end at or after the start", () => {
    const tm = makeManager();
    const take = tm.addTake({ durationSeconds: 10 });
    tm.setTrim(take.id, 8, 2);
    expect(tm.list()[0]!.trimStartSeconds).toBe(8);
    expect(tm.list()[0]!.trimEndSeconds).toBe(8);
  });

  it("throws for an unknown id", () => {
    const tm = makeManager();
    expect(() => tm.setTrim("nope", 0, 1)).toThrow(/unknown take/i);
  });
});

describe("discard", () => {
  it("removes the take", () => {
    const tm = makeManager();
    const a = tm.addTake({ durationSeconds: 10 });
    const b = tm.addTake({ durationSeconds: 20 });
    tm.discard(a.id);
    expect(tm.list().map((t) => t.id)).toEqual([b.id]);
  });

  it("clears the selection only when the selected take is discarded", () => {
    const tm = makeManager();
    const a = tm.addTake({ durationSeconds: 10 });
    const b = tm.addTake({ durationSeconds: 20 });
    tm.select(a.id);
    tm.discard(b.id);
    expect(tm.selected()!.id).toBe(a.id);
    tm.discard(a.id);
    expect(tm.selected()).toBeUndefined();
  });

  it("throws for an unknown id", () => {
    const tm = makeManager();
    expect(() => tm.discard("nope")).toThrow(/unknown take/i);
  });
});

describe("uploadTake", () => {
  it("uploads a local take and marks it uploaded", async () => {
    const seen: Take[] = [];
    const tm = makeManager(async (take) => {
      seen.push(take);
    });
    const take = tm.addTake({ name: "A", durationSeconds: 10 });
    const uploaded = await tm.uploadTake(take.id);
    expect(seen.map((t) => t.id)).toEqual([take.id]);
    expect(uploaded.status).toBe("uploaded");
    expect(tm.list()[0]!.status).toBe("uploaded");
  });

  it("shows the take as uploading while the upload runs", async () => {
    const d = deferred();
    const tm = makeManager(() => d.promise);
    const take = tm.addTake({ durationSeconds: 10 });
    const pending = tm.uploadTake(take.id);
    expect(tm.list()[0]!.status).toBe("uploading");
    d.resolve();
    await pending;
    expect(tm.list()[0]!.status).toBe("uploaded");
  });

  it("marks the take failed with the error and rejects when the upload fails", async () => {
    const tm = makeManager(async () => {
      throw new Error("network down");
    });
    const take = tm.addTake({ durationSeconds: 10 });
    await expect(tm.uploadTake(take.id)).rejects.toThrow("network down");
    const failed = tm.list()[0]!;
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("network down");
  });

  it("uploads once when called twice while the first upload runs", async () => {
    const d = deferred();
    let calls = 0;
    const tm = makeManager(() => {
      calls += 1;
      return d.promise;
    });
    const take = tm.addTake({ durationSeconds: 10 });
    const first = tm.uploadTake(take.id);
    const second = tm.uploadTake(take.id);
    d.resolve();
    await Promise.all([first, second]);
    expect(calls).toBe(1);
  });

  it("uploads once when called again after the upload finished", async () => {
    let calls = 0;
    const tm = makeManager(async () => {
      calls += 1;
    });
    const take = tm.addTake({ durationSeconds: 10 });
    await tm.uploadTake(take.id);
    await tm.uploadTake(take.id);
    expect(calls).toBe(1);
    expect(tm.list()[0]!.status).toBe("uploaded");
  });

  it("rejects recording and interrupted takes", async () => {
    const tm = makeManager();
    const take = tm.beginTake();
    await expect(tm.uploadTake(take.id)).rejects.toThrow(/cannot be uploaded/);
    tm.interruptTake(take.id);
    await expect(tm.uploadTake(take.id)).rejects.toThrow(/cannot be uploaded/);
  });

  it("rejects an unknown id", async () => {
    const tm = makeManager();
    await expect(tm.uploadTake("nope")).rejects.toThrow(/unknown take/i);
  });
});

describe("retryUpload", () => {
  it("re-uploads a failed take and clears the error", async () => {
    let calls = 0;
    const tm = makeManager(async () => {
      calls += 1;
      if (calls === 1) throw new Error("network down");
    });
    const take = tm.addTake({ durationSeconds: 10 });
    await expect(tm.uploadTake(take.id)).rejects.toThrow("network down");
    expect(tm.list()[0]!.status).toBe("failed");
    const retried = await tm.retryUpload(take.id);
    expect(calls).toBe(2);
    expect(retried.status).toBe("uploaded");
    expect(tm.list()[0]!.status).toBe("uploaded");
    expect(tm.list()[0]!.error).toBeUndefined();
  });

  it("re-uploads a failed take through uploadTake as well", async () => {
    let calls = 0;
    const tm = makeManager(async () => {
      calls += 1;
      if (calls === 1) throw new Error("network down");
    });
    const take = tm.addTake({ durationSeconds: 10 });
    await expect(tm.uploadTake(take.id)).rejects.toThrow("network down");
    await tm.uploadTake(take.id);
    expect(calls).toBe(2);
    expect(tm.list()[0]!.status).toBe("uploaded");
  });

  it("joins an upload already in flight instead of starting another", async () => {
    const d = deferred();
    let calls = 0;
    const tm = makeManager(() => {
      calls += 1;
      return d.promise;
    });
    const take = tm.addTake({ durationSeconds: 10 });
    const first = tm.uploadTake(take.id);
    const retry = tm.retryUpload(take.id);
    d.resolve();
    await Promise.all([first, retry]);
    expect(calls).toBe(1);
  });

  it("rejects an unknown id", async () => {
    const tm = makeManager();
    await expect(tm.retryUpload("nope")).rejects.toThrow(/unknown take/i);
  });
});

describe("late upload completion", () => {
  it("updates only its own take and never moves the selection", async () => {
    const d = deferred();
    const tm = makeManager(() => d.promise);
    const a = tm.addTake({ name: "A", durationSeconds: 10 });
    const b = tm.addTake({ name: "B", durationSeconds: 20 });
    tm.select(a.id);
    const pending = tm.uploadTake(a.id);
    tm.select(b.id); // the selection moves on while A uploads
    d.resolve();
    await pending;
    expect(tm.selected()!.id).toBe(b.id);
    const [first, second] = tm.list();
    expect(first!.id).toBe(a.id);
    expect(first!.status).toBe("uploaded");
    expect(second!.id).toBe(b.id);
    expect(second!.status).toBe("local");
  });

  it("does not bring back a take discarded during its upload", async () => {
    const d = deferred();
    const tm = makeManager(() => d.promise);
    const take = tm.addTake({ name: "A", durationSeconds: 10 });
    tm.select(take.id);
    const pending = tm.uploadTake(take.id);
    tm.discard(take.id);
    expect(tm.list()).toHaveLength(0);
    expect(tm.selected()).toBeUndefined();
    d.resolve();
    await pending; // the upload itself still succeeds
    expect(tm.list()).toHaveLength(0);
    expect(tm.selected()).toBeUndefined();
  });

  it("keeps a discarded take gone when its upload fails late", async () => {
    const d = deferred();
    const tm = makeManager(() => d.promise);
    const take = tm.addTake({ durationSeconds: 10 });
    const pending = tm.uploadTake(take.id);
    tm.discard(take.id);
    d.reject(new Error("network down"));
    await expect(pending).rejects.toThrow("network down");
    expect(tm.list()).toHaveLength(0);
  });
});

describe("serialize and deserialize", () => {
  it("round-trips takes, selection and trims", async () => {
    const tm = makeManager();
    const a = tm.addTake({ name: "A", durationSeconds: 10, mimeType: "audio/wav" });
    const b = tm.beginTake("B");
    tm.completeTake(b.id, { recordedDurationSeconds: 30, leadInSeconds: 2, cueSeconds: 1 });
    tm.setTrim(a.id, 1, 9);
    tm.select(b.id);
    await tm.uploadTake(a.id);

    const restored = TakeManager.deserialize(tm.serialize(), { upload: async () => {} });
    expect(restored.list().map((t) => t.id)).toEqual([a.id, b.id]);
    const [ra, rb] = restored.list();
    expect(ra).toEqual({
      id: a.id,
      name: "A",
      status: "uploaded",
      mimeType: "audio/wav",
      durationSeconds: 10,
      trimStartSeconds: 1,
      trimEndSeconds: 9,
    });
    expect(rb).toEqual({ id: b.id, name: "B", status: "local", durationSeconds: 27, trimStartSeconds: 0, trimEndSeconds: 27 });
    expect(restored.selected()!.id).toBe(b.id);
  });

  it("restores an uploading take as failed, never uploaded, and can retry it", async () => {
    const d = deferred();
    const tm = makeManager(() => d.promise);
    const take = tm.addTake({ name: "A", durationSeconds: 10 });
    tm.select(take.id);
    const pending = tm.uploadTake(take.id);
    const saved = tm.serialize(); // saved while the upload is still running
    d.resolve();
    await pending;

    let calls = 0;
    const restored = TakeManager.deserialize(saved, {
      upload: async () => {
        calls += 1;
      },
    });
    const restoredTake = restored.list()[0]!;
    expect(restoredTake.status).toBe("failed");
    expect(restoredTake.status).not.toBe("uploaded");
    expect(restored.selected()!.id).toBe(take.id);
    const retried = await restored.retryUpload(take.id);
    expect(calls).toBe(1);
    expect(retried.status).toBe("uploaded");
  });

  it("restores a recording take as interrupted", async () => {
    const tm = makeManager();
    const take = tm.beginTake("A");
    const restored = TakeManager.deserialize(tm.serialize(), { upload: async () => {} });
    expect(restored.list()[0]!.status).toBe("interrupted");
    expect(restored.list()[0]!.id).toBe(take.id);
    // and it still cannot be selected or uploaded
    expect(() => restored.select(take.id)).toThrow(/cannot be selected/);
    await expect(restored.uploadTake(take.id)).rejects.toThrow(/cannot be uploaded/);
  });

  it("keeps a failed take's error and an uploaded take's status", async () => {
    const tm = makeManager(async (take) => {
      if (take.name === "F") throw new Error("network down");
    });
    const failed = tm.addTake({ name: "F", durationSeconds: 5 });
    const uploaded = tm.addTake({ name: "U", durationSeconds: 6 });
    await expect(tm.uploadTake(failed.id)).rejects.toThrow("network down");
    await tm.uploadTake(uploaded.id);
    const restored = TakeManager.deserialize(tm.serialize(), { upload: async () => {} });
    const [rf, ru] = restored.list();
    expect(rf!.status).toBe("failed");
    expect(rf!.error).toBe("network down");
    expect(ru!.status).toBe("uploaded");
  });

  it("drops a selection that a reload makes unselectable", () => {
    const json = JSON.stringify({
      takes: [{ id: "a", name: "A", status: "recording", durationSeconds: 0, trimStartSeconds: 0, trimEndSeconds: 0 }],
      selectedId: "a",
    });
    const restored = TakeManager.deserialize(json, { upload: async () => {} });
    expect(restored.list()[0]!.status).toBe("interrupted");
    expect(restored.selected()).toBeUndefined();
  });

  it("throws on malformed json", () => {
    expect(() => TakeManager.deserialize("not json", { upload: async () => {} })).toThrow();
    expect(() => TakeManager.deserialize("{}", { upload: async () => {} })).toThrow(/invalid/i);
    expect(() =>
      TakeManager.deserialize('{"takes": [{"id": "x", "status": "bogus"}]}', { upload: async () => {} }),
    ).toThrow(/invalid/i);
  });
});

describe("unknown ids", () => {
  it("throws from every method that takes an id", async () => {
    const tm = makeManager();
    expect(() => tm.completeTake("nope", { recordedDurationSeconds: 1 })).toThrow(/unknown take/i);
    expect(() => tm.interruptTake("nope")).toThrow(/unknown take/i);
    expect(() => tm.select("nope")).toThrow(/unknown take/i);
    expect(() => tm.rename("nope", "x")).toThrow(/unknown take/i);
    expect(() => tm.setTrim("nope", 0, 1)).toThrow(/unknown take/i);
    expect(() => tm.discard("nope")).toThrow(/unknown take/i);
    await expect(tm.uploadTake("nope")).rejects.toThrow(/unknown take/i);
    await expect(tm.retryUpload("nope")).rejects.toThrow(/unknown take/i);
  });
});

describe("take references", () => {
  it("accepts the take itself where an id is expected", async () => {
    const tm = makeManager();
    const take = tm.beginTake("A");
    tm.completeTake(take, { recordedDurationSeconds: 10 });
    tm.setTrim(take, 1, 2);
    tm.rename(take, "B");
    tm.select(take);
    expect(tm.selected()!.name).toBe("B");
    await tm.uploadTake(take);
    expect(take.status).toBe("uploaded");
    tm.discard(take);
    expect(tm.list()).toHaveLength(0);
  });
});

describe("list", () => {
  it("lists takes with their durations, trims and upload status", async () => {
    const d = deferred();
    const tm = makeManager(() => d.promise);
    const a = tm.addTake({ name: "A", durationSeconds: 10 });
    const b = tm.addTake({ name: "B", durationSeconds: 20 });
    tm.setTrim(b.id, 2, 18);
    const pending = tm.uploadTake(a.id);
    expect(
      tm.list().map((t) => ({
        name: t.name,
        duration: t.durationSeconds,
        trim: [t.trimStartSeconds, t.trimEndSeconds],
        status: t.status,
      })),
    ).toEqual([
      { name: "A", duration: 10, trim: [0, 10], status: "uploading" },
      { name: "B", duration: 20, trim: [2, 18], status: "local" },
    ]);
    d.resolve();
    await pending;
    expect(tm.list()[0]!.status).toBe("uploaded");
  });
});
