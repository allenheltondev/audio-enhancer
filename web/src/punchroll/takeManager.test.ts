import { describe, expect, it } from "vitest";
import { TakeManager, type Take } from "./takeManager";

// A manager whose uploads are recorded and can be failed or held open by each test.
function setup(behavior: (take: Take, call: number) => Promise<void> = () => Promise.resolve()) {
  const calls: Take[] = [];
  let n = 0;
  const manager = new TakeManager({
    upload: (take) => {
      calls.push(take);
      return behavior(take, calls.length);
    },
    createId: () => `take-${++n}`,
  });
  return { manager, calls };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const local = (manager: TakeManager, name = "A", durationSeconds = 10): Take =>
  manager.addTake({ name, durationSeconds });

describe("recording a take", () => {
  it("lists the take under its name, or a default one", () => {
    const { manager } = setup();
    const take = manager.beginTake("Verse 1");
    expect(take.status).toBe("recording");
    expect(manager.list().map((t) => t.name)).toEqual(["Verse 1"]);
    expect(manager.beginTake().name).toBe("Take 2");
  });

  it("excludes lead-in and cue seconds from the duration and the default trim", () => {
    const { manager } = setup();
    const take = manager.beginTake("A");
    manager.completeTake(take.id, {
      recordedDurationSeconds: 100,
      leadInSeconds: 4,
      cueSeconds: 6,
      mimeType: "audio/wav",
    });
    const done = manager.list()[0]!;
    expect(done.status).toBe("local");
    expect(done.durationSeconds).toBe(90);
    expect(done.trimStartSeconds).toBe(0);
    expect(done.trimEndSeconds).toBe(90);
    expect(done.mimeType).toBe("audio/wav");
  });

  it("keeps the whole recorded pass when there is no lead-in or cue", () => {
    const { manager } = setup();
    const take = manager.beginTake();
    manager.completeTake(take.id, { recordedDurationSeconds: 12.5 });
    expect(manager.list()[0]!.durationSeconds).toBe(12.5);
    expect(manager.list()[0]!.trimEndSeconds).toBe(12.5);
  });

  it("never ends up with a negative duration", () => {
    const { manager } = setup();
    const take = manager.beginTake();
    manager.completeTake(take.id, { recordedDurationSeconds: 3, leadInSeconds: 5, cueSeconds: 5 });
    expect(manager.list()[0]!.durationSeconds).toBe(0);
    expect(manager.list()[0]!.trimEndSeconds).toBe(0);
  });

  it("leaves a finished take alone when completed or interrupted again", () => {
    const { manager } = setup();
    const a = local(manager, "A", 10);
    manager.completeTake(a.id, { recordedDurationSeconds: 99 });
    manager.interruptTake(a.id);
    expect(manager.list()[0]).toMatchObject({ status: "local", durationSeconds: 10 });
  });
});

describe("interrupted and recording takes", () => {
  it("marks a broken-off take interrupted", () => {
    const { manager } = setup();
    const take = manager.beginTake();
    manager.interruptTake(take.id);
    expect(manager.list()[0]!.status).toBe("interrupted");
  });

  it("cannot be selected or uploaded while recording or interrupted", async () => {
    const { manager, calls } = setup();
    const recording = manager.beginTake("rec");
    expect(() => manager.select(recording.id)).toThrow();
    await expect(manager.uploadTake(recording.id)).rejects.toThrow();
    await expect(manager.retryUpload(recording.id)).rejects.toThrow();
    manager.interruptTake(recording.id);
    expect(() => manager.select(recording.id)).toThrow();
    await expect(manager.uploadTake(recording.id)).rejects.toThrow();
    await expect(manager.retryUpload(recording.id)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe("adding a take", () => {
  it("lists a finished take as local with its duration and full trim window", () => {
    const { manager } = setup();
    const take = manager.addTake({ name: "Imported", durationSeconds: 30, mimeType: "audio/mp3" });
    expect(take.status).toBe("local");
    expect(manager.list()[0]).toMatchObject({
      name: "Imported",
      durationSeconds: 30,
      trimStartSeconds: 0,
      trimEndSeconds: 30,
      mimeType: "audio/mp3",
    });
  });
});

describe("selection", () => {
  it("selects a take and reports it", () => {
    const { manager } = setup();
    const a = local(manager, "A");
    const b = local(manager, "B");
    expect(manager.selected()).toBeUndefined();
    manager.select(a.id);
    expect(manager.selected()!.id).toBe(a.id);
    manager.select(b.id);
    expect(manager.selected()!.id).toBe(b.id);
  });

  it("clears the selection when the selected take is discarded", () => {
    const { manager } = setup();
    const a = local(manager, "A");
    manager.select(a.id);
    manager.discard(a.id);
    expect(manager.selected()).toBeUndefined();
    expect(manager.list()).toHaveLength(0);
  });

  it("accepts the take itself where an id is expected", () => {
    const { manager } = setup();
    const a = local(manager, "A");
    manager.select(a);
    manager.rename(a, "B");
    manager.setTrim(a, 1, 2);
    expect(manager.selected()!.name).toBe("B");
    manager.discard(a);
    expect(manager.list()).toHaveLength(0);
  });
});

describe("rename and trim", () => {
  it("renames a take", () => {
    const { manager } = setup();
    const a = local(manager, "A");
    manager.rename(a.id, "Chorus");
    expect(manager.list()[0]!.name).toBe("Chorus");
  });

  it("clamps the trim window to the take's duration", () => {
    const { manager } = setup();
    const a = local(manager, "A", 10);
    manager.setTrim(a.id, 2, 8);
    expect(manager.list()[0]).toMatchObject({ trimStartSeconds: 2, trimEndSeconds: 8 });
    manager.setTrim(a.id, -5, 100);
    expect(manager.list()[0]).toMatchObject({ trimStartSeconds: 0, trimEndSeconds: 10 });
  });
});

describe("uploading", () => {
  it("marks the take uploading, then uploaded, and uploads it once", async () => {
    const hold = deferred();
    const { manager, calls } = setup(() => hold.promise);
    const a = local(manager, "A");
    const flight = manager.uploadTake(a.id);
    expect(manager.list()[0]!.status).toBe("uploading");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.id).toBe(a.id);
    hold.resolve();
    const done = await flight;
    expect(done.status).toBe("uploaded");
    expect(manager.list()[0]!.status).toBe("uploaded");
  });

  it("uploads once when asked twice, concurrently or after the fact", async () => {
    const { manager, calls } = setup();
    const a = local(manager, "A");
    await Promise.all([manager.uploadTake(a.id), manager.uploadTake(a.id)]);
    await manager.uploadTake(a.id);
    expect(calls).toHaveLength(1);
    expect(manager.list()[0]!.status).toBe("uploaded");
  });

  it("marks a failed upload with its error, and retryUpload uploads again", async () => {
    let attempt = 0;
    const { manager, calls } = setup(() =>
      ++attempt === 1 ? Promise.reject(new Error("network down")) : Promise.resolve(),
    );
    const a = local(manager, "A");
    const failed = await manager.uploadTake(a.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("network down");
    expect(manager.list()[0]).toMatchObject({ status: "failed", error: "network down" });
    const retried = await manager.retryUpload(a.id);
    expect(retried.status).toBe("uploaded");
    expect(retried.error).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(manager.list()[0]!.status).toBe("uploaded");
  });

  it("does not upload again through uploadTake once a take has failed or uploaded", async () => {
    const { manager, calls } = setup(() => Promise.reject(new Error("nope")));
    const a = local(manager, "A");
    await manager.uploadTake(a.id);
    await manager.uploadTake(a.id);
    expect(calls).toHaveLength(1);
    expect(manager.list()[0]!.status).toBe("failed");
  });
});

describe("late upload completions", () => {
  it("updates only its own take and never moves the selection", async () => {
    const hold = deferred();
    const { manager } = setup(() => hold.promise);
    const a = local(manager, "A");
    const b = local(manager, "B");
    const c = local(manager, "C");
    manager.select(a.id);
    const flight = manager.uploadTake(b.id);
    manager.select(c.id); // the selection changes while the upload runs
    hold.resolve();
    await flight;
    expect(manager.selected()!.id).toBe(c.id);
    expect(manager.list().find((t) => t.id === b.id)!.status).toBe("uploaded");
    expect(manager.list().find((t) => t.id === a.id)!.status).toBe("local");
  });

  it("does not undo a discard made while the upload ran", async () => {
    const hold = deferred();
    const { manager } = setup(() => hold.promise);
    const a = local(manager, "A");
    const b = local(manager, "B");
    manager.select(b.id);
    const flight = manager.uploadTake(b.id);
    manager.discard(b.id);
    hold.resolve();
    await flight;
    expect(manager.list().map((t) => t.id)).toEqual([a.id]);
    expect(manager.selected()).toBeUndefined();
  });

  it("does not resurrect a discarded take when the upload fails late", async () => {
    const hold = deferred();
    const { manager } = setup(() => hold.promise);
    const b = local(manager, "B");
    const flight = manager.uploadTake(b.id);
    manager.discard(b.id);
    hold.reject(new Error("late failure"));
    await flight;
    expect(manager.list()).toHaveLength(0);
  });
});

describe("reload", () => {
  it("restores takes, the selection and the trims", () => {
    const { manager } = setup();
    const a = local(manager, "A", 10);
    const b = local(manager, "B", 20);
    manager.rename(b.id, "Bridge");
    manager.setTrim(a.id, 1, 9);
    manager.select(b.id);
    const restored = TakeManager.deserialize(manager.serialize(), { upload: () => Promise.resolve() });
    expect(restored.list().map((t) => t.name)).toEqual(["A", "Bridge"]);
    expect(restored.list()[0]).toMatchObject({ durationSeconds: 10, trimStartSeconds: 1, trimEndSeconds: 9 });
    expect(restored.selected()!.id).toBe(b.id);
  });

  it("brings a take back as failed when it was uploading, never uploaded", async () => {
    const hold = deferred();
    const { manager } = setup(() => hold.promise);
    const a = local(manager, "A");
    manager.select(a.id);
    const flight = manager.uploadTake(a.id);
    const restored = TakeManager.deserialize(manager.serialize(), { upload: () => Promise.resolve() });
    expect(restored.list()[0]!.status).toBe("failed");
    expect(restored.selected()!.id).toBe(a.id);
    hold.resolve();
    await flight;
    // The live manager was not rewritten by serialize: its take really did upload.
    expect(manager.list()[0]!.status).toBe("uploaded");
  });

  it("brings a take back as interrupted when it was recording", () => {
    const { manager } = setup();
    manager.beginTake("Half done");
    const restored = TakeManager.deserialize(manager.serialize(), { upload: () => Promise.resolve() });
    expect(restored.list()[0]!.status).toBe("interrupted");
  });

  it("keeps a failed take's error across a reload and retries through the new deps", async () => {
    const { manager } = setup(() => Promise.reject(new Error("disk full")));
    const a = local(manager, "A");
    await manager.uploadTake(a.id);
    const calls: string[] = [];
    const restored = TakeManager.deserialize(manager.serialize(), {
      upload: (take) => {
        calls.push(take.id);
        return Promise.resolve();
      },
    });
    expect(restored.list()[0]).toMatchObject({ status: "failed", error: "disk full" });
    const retried = await restored.retryUpload(a.id);
    expect(retried.status).toBe("uploaded");
    expect(calls).toEqual([a.id]);
  });
});

describe("unknown ids", () => {
  it("throws from every method that takes an id", async () => {
    const { manager } = setup();
    local(manager, "A");
    expect(() => manager.completeTake("missing", { recordedDurationSeconds: 1 })).toThrow();
    expect(() => manager.interruptTake("missing")).toThrow();
    expect(() => manager.select("missing")).toThrow();
    expect(() => manager.rename("missing", "x")).toThrow();
    expect(() => manager.setTrim("missing", 0, 1)).toThrow();
    expect(() => manager.discard("missing")).toThrow();
    await expect(manager.uploadTake("missing")).rejects.toThrow();
    await expect(manager.retryUpload("missing")).rejects.toThrow();
  });
});
