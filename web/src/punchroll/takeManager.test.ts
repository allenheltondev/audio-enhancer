import { describe, expect, it, vi } from "vitest";
import { TakeManager, type Take, type TakeManagerDeps } from "./takeManager";

/** A manager whose uploads end when the test says so; `uploads` has them in the order they started. */
function setup() {
  const uploads: { take: Take; succeed(): void; fail(error?: unknown): void }[] = [];
  const upload = vi.fn((take: Take) => new Promise<void>((resolve, reject) => { uploads.push({ take, succeed: resolve, fail: reject }); }));
  let n = 0;
  const deps: TakeManagerDeps = { upload, createId: () => `t${++n}` };
  return { takes: new TakeManager(deps), deps, upload, uploads };
}
const find = (takes: TakeManager, id: string) => takes.list().find((take) => take.id === id);
const statuses = (takes: TakeManager) => takes.list().map((take) => take.status);

describe("recording a take", () => {
  it("leaves the lead-in and the cue out of the length and the trim", () => {
    const { takes } = setup();
    const { id } = takes.beginTake("Intro");
    expect(find(takes, id)).toEqual({ id, name: "Intro", status: "recording", durationSeconds: 0, trimStartSeconds: 0, trimEndSeconds: 0 });
    const take = takes.completeTake(id, { recordedDurationSeconds: 10.3, leadInSeconds: 4.2, cueSeconds: 0.1, mimeType: "audio/webm" });
    expect(take).toEqual({ id, name: "Intro", status: "local", mimeType: "audio/webm", durationSeconds: 6, trimStartSeconds: 0, trimEndSeconds: 6 });
    expect(takes.list()).toEqual([take]);
  });

  it("counts everything when only the take was recorded", () => {
    const { takes } = setup();
    expect(takes.completeTake(takes.beginTake().id, { recordedDurationSeconds: 4.5 })).toMatchObject({ durationSeconds: 4.5, trimEndSeconds: 4.5 });
  });

  it("is empty, never negative, when it stops before the cue is over", () => {
    const { takes } = setup();
    const take = takes.completeTake(takes.beginTake().id, { recordedDurationSeconds: 3, leadInSeconds: 5, cueSeconds: 1 });
    expect(take).toMatchObject({ status: "local", durationSeconds: 0, trimStartSeconds: 0, trimEndSeconds: 0 });
  });

  it("refuses lengths that are not seconds, and goes on recording", () => {
    const { takes } = setup();
    const { id } = takes.beginTake();
    for (const recording of [{ recordedDurationSeconds: NaN }, { recordedDurationSeconds: Infinity }, { recordedDurationSeconds: 5, leadInSeconds: -1 }, { recordedDurationSeconds: 5, cueSeconds: NaN }]) {
      expect(() => takes.completeTake(id, recording)).toThrow("zero or more seconds");
    }
    expect(find(takes, id)).toMatchObject({ status: "recording", durationSeconds: 0 });
    expect(() => takes.addTake({ durationSeconds: -1 })).toThrow("zero or more seconds");
    expect(takes.list()).toHaveLength(1);
  });

  it("ends once: completing it again would undo the trim", () => {
    const { takes } = setup();
    const { id } = takes.beginTake();
    takes.completeTake(id, { recordedDurationSeconds: 5 });
    takes.setTrim(id, 1, 2);
    expect(() => takes.completeTake(id, { recordedDurationSeconds: 5 })).toThrow("not being recorded");
    expect(() => takes.interruptTake(id)).toThrow("not being recorded");
    expect(find(takes, id)).toMatchObject({ status: "local", trimStartSeconds: 1, trimEndSeconds: 2 });
  });
});

describe("an unfinished take", () => {
  it("cannot be selected or uploaded, while recording or once interrupted", async () => {
    const { takes, upload } = setup();
    const good = takes.addTake({ durationSeconds: 3 });
    takes.select(good.id);
    const { id } = takes.beginTake();
    for (const status of ["recording", "interrupted"]) {
      if (status === "interrupted") takes.interruptTake(id);
      expect(() => takes.select(id)).toThrow();
      await expect(takes.uploadTake(id)).rejects.toThrow();
      await expect(takes.retryUpload(id)).rejects.toThrow();
      expect(find(takes, id)!.status).toBe(status);
    }
    expect(takes.selected()!.id).toBe(good.id);
    expect(upload).not.toHaveBeenCalled();
  });

  it("stays interrupted, and makes way for another take", () => {
    const { takes } = setup();
    const { id } = takes.beginTake();
    takes.interruptTake(id);
    expect(takes.interruptTake(id).status).toBe("interrupted"); // the same failure, reported twice
    expect(() => takes.completeTake(id, { recordedDurationSeconds: 5 })).toThrow("not being recorded");
    takes.completeTake(takes.beginTake().id, { recordedDurationSeconds: 5 });
    expect(statuses(takes)).toEqual(["interrupted", "local"]);
    takes.discard(id);
    expect(statuses(takes)).toEqual(["local"]);
  });
});

describe("the list", () => {
  it("names takes by number unless they are given a name, and never uses one twice", () => {
    const { takes } = setup();
    const first = takes.beginTake();
    takes.addTake({ durationSeconds: 1, name: "  Slower " });
    takes.addTake({ durationSeconds: 1, name: " " });
    expect(takes.list().map((take) => take.name)).toEqual(["Take 1", "Slower", "Take 3"]);
    takes.discard(first.id);
    takes.beginTake();
    expect(takes.list().map((take) => take.name)).toEqual(["Slower", "Take 3", "Take 4"]);
  });

  it("renames a take, but not to nothing", () => {
    const { takes } = setup();
    const { id } = takes.beginTake();
    expect(takes.rename(id, " Calmer ").name).toBe("Calmer");
    expect(() => takes.rename(id, "  ")).toThrow("needs a name");
    expect(find(takes, id)!.name).toBe("Calmer");
  });

  it("keeps the trim inside the take", () => {
    const { takes } = setup();
    const { id } = takes.addTake({ durationSeconds: 10 });
    const trim = (start: number, end: number) => { const t = takes.setTrim(id, start, end); return [t.trimStartSeconds, t.trimEndSeconds]; };
    expect(find(takes, id)).toMatchObject({ trimStartSeconds: 0, trimEndSeconds: 10 });
    expect(trim(2.5, 7)).toEqual([2.5, 7]);
    expect(trim(-3, 99)).toEqual([0, 10]);
    expect(trim(12, 15)).toEqual([10, 10]);
    expect(trim(8, 2)).toEqual([2, 8]);
    for (const [start, end] of [[NaN, 5], [5, NaN]] as const) expect(() => takes.setTrim(id, start, end)).toThrow("a start and an end");
    expect(find(takes, id)).toMatchObject({ trimStartSeconds: 2, trimEndSeconds: 8 });
  });

  it("selects one take, and none once that is discarded", () => {
    const { takes } = setup();
    const [a, b] = [takes.addTake({ durationSeconds: 1 }), takes.addTake({ durationSeconds: 2 })];
    expect(takes.selected()).toBeUndefined();
    takes.select(a.id);
    takes.discard(b.id);
    expect(takes.selected()).toEqual(a);
    takes.discard(a.id);
    expect(takes.selected()).toBeUndefined();
    expect(takes.list()).toEqual([]);
  });

  it("hands out copies", () => {
    const { takes } = setup();
    const { id } = takes.addTake({ durationSeconds: 10, name: "A" });
    takes.select(id);
    const before = takes.list();
    takes.rename(id, "B");
    expect(before[0]!.name).toBe("A");
    for (const take of [takes.list()[0]!, takes.selected()!, takes.setTrim(id, 0, 10)]) take.name = "changed outside";
    expect(find(takes, id)!.name).toBe("B");
  });

  it("makes its own ids when it is not given a way to", () => {
    const takes = new TakeManager({ upload: async () => {} });
    const ids = [takes.beginTake().id, takes.addTake({ durationSeconds: 1 }).id];
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(2);
  });

  it("refuses an id it does not have", async () => {
    const { takes, upload } = setup();
    const { id } = takes.addTake({ durationSeconds: 1 });
    takes.discard(id); // one it no longer has
    for (const call of [
      () => takes.completeTake(id, { recordedDurationSeconds: 1 }), () => takes.interruptTake(id), () => takes.select(id),
      () => takes.rename(id, "x"), () => takes.setTrim(id, 0, 1), () => takes.discard(id),
    ]) expect(call).toThrow("no take with the id");
    await expect(takes.uploadTake(id)).rejects.toThrow("no take with the id");
    await expect(takes.retryUpload(id)).rejects.toThrow("no take with the id");
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("uploading", () => {
  it("shows where it stands", async () => {
    const { takes, uploads } = setup();
    const { id } = takes.addTake({ durationSeconds: 5, name: "A" });
    const done = takes.uploadTake(id);
    expect(find(takes, id)!.status).toBe("uploading");
    expect(uploads[0]!.take).toMatchObject({ id, name: "A", durationSeconds: 5 });
    uploads[0]!.succeed();
    expect(await done).toMatchObject({ id, status: "uploaded" });
    expect(find(takes, id)!.status).toBe("uploaded");
    expect(uploads[0]!.take.status).toBe("uploading"); // what upload() was given is a copy too
  });

  it("keeps why it failed until it is tried again", async () => {
    const { takes, upload, uploads } = setup();
    const { id } = takes.addTake({ durationSeconds: 5 });
    const first = takes.uploadTake(id);
    uploads[0]!.fail(new Error("The connection was lost."));
    expect(await first).toMatchObject({ status: "failed", error: "The connection was lost." });
    expect(find(takes, id)).toMatchObject({ status: "failed", error: "The connection was lost." });
    expect(takes.select(id).status).toBe("failed"); // it is still here to use
    const second = takes.retryUpload(id);
    expect(find(takes, id)).toMatchObject({ status: "uploading" });
    expect(find(takes, id)).not.toHaveProperty("error");
    uploads[1]!.succeed();
    expect(await second).not.toHaveProperty("error");
    expect(statuses(takes)).toEqual(["uploaded"]);
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("always gives a reason, and can be retried when it fails at once", async () => {
    const failures = [() => Promise.reject("offline"), () => Promise.reject(), () => { throw new Error("No audio for this take."); }];
    const upload = vi.fn(async () => {}).mockImplementationOnce(failures[0]!).mockImplementationOnce(failures[1]!).mockImplementationOnce(failures[2]!);
    const takes = new TakeManager({ upload });
    const { id } = takes.addTake({ durationSeconds: 5 });
    expect((await takes.uploadTake(id)).error).toBe("offline");
    expect((await takes.retryUpload(id)).error).toBe("The upload failed.");
    expect((await takes.retryUpload(id)).error).toBe("No audio for this take.");
    expect((await takes.retryUpload(id)).status).toBe("uploaded");
  });

  it("sends a take once, however often it is asked to", async () => {
    const { takes, upload, uploads } = setup();
    const { id } = takes.addTake({ durationSeconds: 5 });
    const asked = [takes.uploadTake(id), takes.uploadTake(id), takes.retryUpload(id)];
    uploads[0]!.succeed();
    for (const take of await Promise.all(asked)) expect(take.status).toBe("uploaded");
    expect((await takes.uploadTake(id)).status).toBe("uploaded");
    expect((await takes.retryUpload(id)).status).toBe("uploaded");
    expect(upload).toHaveBeenCalledOnce();
  });
});

describe("an upload that ends late", () => {
  it("changes its own take only: not the selection, nor what was edited meanwhile", async () => {
    const { takes, uploads } = setup();
    const [a, b, c] = [1, 2, 3].map(() => takes.addTake({ durationSeconds: 10 })) as [Take, Take, Take];
    takes.select(a.id);
    const [first, second] = [takes.uploadTake(a.id), takes.uploadTake(b.id)];
    takes.select(c.id);
    takes.rename(a.id, "Best");
    takes.setTrim(a.id, 1, 9);

    uploads[1]!.fail(new Error("Too large.")); // they need not end in the order they started
    await second;
    expect(statuses(takes)).toEqual(["uploading", "failed", "local"]);
    expect(takes.selected()).toEqual(c);

    uploads[0]!.succeed();
    await first;
    expect(find(takes, a.id)).toEqual({ ...a, name: "Best", status: "uploaded", trimStartSeconds: 1, trimEndSeconds: 9 });
    expect(find(takes, b.id)).toMatchObject({ status: "failed", error: "Too large." });
    expect(takes.selected()).toEqual(c);
  });

  it("does not bring back a take discarded meanwhile", async () => {
    for (const end of ["succeed", "fail"] as const) {
      const { takes, uploads } = setup();
      const [gone, kept] = [takes.addTake({ durationSeconds: 1 }), takes.addTake({ durationSeconds: 2 })];
      takes.select(gone.id);
      const done = takes.uploadTake(gone.id);
      takes.discard(gone.id);
      uploads[0]![end]();
      await done;
      expect(takes.list()).toEqual([kept]);
      expect(takes.selected()).toBeUndefined();
    }
  });

  it("is not taken for the upload of a newer take with the same id", async () => {
    const { uploads, upload } = setup();
    const takes = new TakeManager({ upload, createId: () => "same" });
    const old = takes.uploadTake(takes.addTake({ durationSeconds: 1 }).id);
    takes.select("same");
    takes.discard("same");
    takes.addTake({ durationSeconds: 2 });
    expect(takes.selected()).toBeUndefined();
    const fresh = takes.uploadTake("same");
    uploads[0]!.succeed();
    await old;
    expect(statuses(takes)).toEqual(["uploading"]);
    uploads[1]!.succeed();
    expect(await fresh).toMatchObject({ status: "uploaded", durationSeconds: 2 });
  });
});

describe("a reload", () => {
  it("brings back the takes, their trims and the selection", async () => {
    const { takes, deps, uploads } = setup();
    const { id } = takes.beginTake("Best");
    takes.completeTake(id, { recordedDurationSeconds: 12, leadInSeconds: 2, mimeType: "audio/webm" });
    takes.setTrim(id, 0.5, 8);
    takes.select(id);
    for (const end of ["succeed", "fail"] as const) {
      const done = takes.uploadTake(takes.addTake({ durationSeconds: 3 }).id);
      uploads.at(-1)![end](new Error("Offline."));
      await done;
    }
    takes.interruptTake(takes.beginTake().id);

    const restored = TakeManager.deserialize(takes.serialize(), deps);
    expect(statuses(restored)).toEqual(["local", "uploaded", "failed", "interrupted"]);
    expect(restored.list()).toEqual(takes.list());
    expect(restored.selected()).toEqual(takes.selected());
    expect(restored.selected()).toMatchObject({ id, name: "Best", mimeType: "audio/webm", durationSeconds: 10, trimStartSeconds: 0.5, trimEndSeconds: 8 });
  });

  it("brings back nothing selected, and an empty list", () => {
    const { takes, deps } = setup();
    expect(TakeManager.deserialize(takes.serialize(), deps).list()).toEqual([]);
    takes.addTake({ durationSeconds: 1 });
    expect(TakeManager.deserialize(takes.serialize(), deps).selected()).toBeUndefined();
  });

  it("ends what was under way: an upload has failed, a recording was interrupted", async () => {
    const { takes, deps, upload, uploads } = setup();
    const a = takes.addTake({ durationSeconds: 5 });
    takes.setTrim(a.id, 1, 4);
    takes.select(a.id);
    const old = takes.uploadTake(a.id);
    const b = takes.beginTake();
    const saved = takes.serialize();
    expect(statuses(takes)).toEqual(["uploading", "recording"]); // saving changes nothing

    const restored = TakeManager.deserialize(saved, deps);
    expect(statuses(restored)).toEqual(["failed", "interrupted"]);
    expect(restored.selected()).toMatchObject({ id: a.id, trimStartSeconds: 1, trimEndSeconds: 4, error: expect.stringMatching(/interrupted/) });
    expect(() => restored.select(b.id)).toThrow();

    // Even if the old page's upload did get through, only a new one makes the restored take uploaded.
    uploads[0]!.succeed();
    await old;
    expect(statuses(restored)[0]).toBe("failed");
    const retry = restored.retryUpload(a.id);
    uploads[1]!.succeed();
    expect(await retry).toMatchObject({ id: a.id, status: "uploaded", trimStartSeconds: 1, trimEndSeconds: 4 });
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("leaves room for more takes, even when ids are counted from the start again", () => {
    const { takes } = setup();
    takes.addTake({ durationSeconds: 1 });
    takes.addTake({ durationSeconds: 2 });
    const restored = TakeManager.deserialize(takes.serialize(), setup().deps);
    restored.beginTake();
    restored.beginTake();
    expect(restored.list().map((take) => take.name)).toEqual(["Take 1", "Take 2", "Take 3", "Take 4"]);
    expect(new Set(restored.list().map((take) => take.id)).size).toBe(4);
    expect(restored.list().slice(0, 2)).toEqual(takes.list());
  });

  it("refuses what it cannot read", () => {
    const { takes, deps } = setup();
    takes.addTake({ durationSeconds: 1 });
    const saved = JSON.parse(takes.serialize());
    const broken = [
      "", "nonsense", "null", "[]", "{}",
      JSON.stringify({ ...saved, version: 2 }),
      JSON.stringify({ ...saved, takes: [null] }),
      JSON.stringify({ ...saved, takes: [{ ...saved.takes[0], status: "lost" }] }),
      JSON.stringify({ ...saved, takes: [{ ...saved.takes[0], durationSeconds: NaN }] }),
    ];
    for (const json of broken) expect(() => TakeManager.deserialize(json, deps), json).toThrow();
  });
});
