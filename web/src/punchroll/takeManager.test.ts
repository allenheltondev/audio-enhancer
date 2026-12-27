import { describe, expect, it, vi } from "vitest";
import { TakeManager, type Take } from "./takeManager";

/** A manager whose takes are t1, t2, ... and whose uploads end when the test says so, in the order they were started. */
function setup() {
  const uploads: { arrive(): void; fail(error: unknown): void }[] = [];
  const upload = vi.fn((_take: Take) => new Promise<void>((resolve, reject) => { uploads.push({ arrive: resolve, fail: reject }); }));
  let n = 0;
  const deps = { upload, createId: () => `t${++n}` };
  return { takes: new TakeManager(deps), deps, upload, uploads };
}
const find = (takes: TakeManager, id: string) => takes.list().find((take) => take.id === id);
/** What a reload sees: the saved takes, read by a page that knows nothing else. */
const reload = (takes: TakeManager) => { const next = setup(); return { ...next, takes: TakeManager.deserialize(takes.serialize(), next.deps) }; };

describe("recording a take", () => {
  it("leaves the lead-in and the cue out of its length and its trim", () => {
    const { takes } = setup();
    expect(takes.beginTake("Intro")).toEqual({ id: "t1", name: "Intro", status: "recording", durationSeconds: 0, trimStartSeconds: 0, trimEndSeconds: 0 });
    const take = takes.completeTake("t1", { recordedDurationSeconds: 12.4, leadInSeconds: 5, cueSeconds: 0.6, mimeType: "audio/webm" });
    expect(take).toEqual({ id: "t1", name: "Intro", status: "local", mimeType: "audio/webm", durationSeconds: 6.8, trimStartSeconds: 0, trimEndSeconds: 6.8 });
    expect(takes.list()).toEqual([take]);
  });

  it("counts everything when nothing was recorded before it, and nothing when it stopped before the cue ended", () => {
    const { takes } = setup();
    takes.beginTake();
    expect(takes.completeTake("t1", { recordedDurationSeconds: 4 })).toMatchObject({ durationSeconds: 4, trimEndSeconds: 4 });
    takes.beginTake();
    expect(takes.completeTake("t2", { recordedDurationSeconds: 3, leadInSeconds: 5, cueSeconds: 1 })).toMatchObject({ status: "local", durationSeconds: 0, trimEndSeconds: 0 });
  });

  it("refuses a length that is not a number and goes on recording", () => {
    const { takes } = setup();
    takes.beginTake();
    // What an <audio> element says about a file straight from MediaRecorder, and what arithmetic on a missing value gives.
    for (const recordedDurationSeconds of [Infinity, NaN]) expect(() => takes.completeTake("t1", { recordedDurationSeconds })).toThrow(RangeError);
    expect(() => takes.completeTake("t1", { recordedDurationSeconds: 5, leadInSeconds: NaN })).toThrow(RangeError);
    expect(() => takes.addTake({ durationSeconds: NaN })).toThrow(RangeError);
    expect(takes.list()).toMatchObject([{ id: "t1", status: "recording", durationSeconds: 0 }]);
  });

  it("completes or interrupts only a take that is being recorded", () => {
    const { takes } = setup();
    takes.beginTake();
    takes.completeTake("t1", { recordedDurationSeconds: 4 });
    takes.beginTake();
    takes.interruptTake("t2");
    for (const id of ["t1", "t2"]) {
      expect(() => takes.completeTake(id, { recordedDurationSeconds: 9 })).toThrow("not being recorded");
      expect(() => takes.interruptTake(id)).toThrow("not being recorded");
    }
    expect(takes.list().map((take) => [take.status, take.durationSeconds])).toEqual([["local", 4], ["interrupted", 0]]);
  });

  it("cannot be selected or uploaded while it is recorded or after it was interrupted", async () => {
    const { takes, upload } = setup();
    takes.addTake({ durationSeconds: 3 });
    takes.select("t1");
    takes.beginTake("Second");
    const refused = async (why: string) => {
      expect(() => takes.select("t2")).toThrow(why);
      await expect(takes.uploadTake("t2")).rejects.toThrow(why);
      await expect(takes.retryUpload("t2")).rejects.toThrow(why);
    };
    await refused("Second is still being recorded");
    expect(takes.interruptTake("t2").status).toBe("interrupted");
    await refused("Second was cut off");
    expect(takes.selected()?.id).toBe("t1");
    expect(upload).not.toHaveBeenCalled();
    takes.discard("t2");
    expect(takes.list().map((take) => take.id)).toEqual(["t1"]);
  });
});

describe("the list", () => {
  it("numbers takes without a name, never giving two the same one", () => {
    const { takes } = setup();
    const names = () => takes.list().map((take) => take.name);
    takes.beginTake();
    takes.addTake({ durationSeconds: 1, name: "  " });
    takes.addTake({ durationSeconds: 1, name: " Better " });
    takes.beginTake();
    expect(names()).toEqual(["Take 1", "Take 2", "Better", "Take 4"]);
    takes.discard("t1");
    takes.discard("t2");
    takes.beginTake();
    expect(names()).toEqual(["Better", "Take 4", "Take 5"]);
  });

  it("renames a take, but not to nothing", () => {
    const { takes } = setup();
    takes.beginTake();
    expect(takes.rename("t1", " Slower ").name).toBe("Slower");
    expect(takes.rename("t1", "   ").name).toBe("Slower");
    expect(takes.list()[0]!.name).toBe("Slower");
  });

  it("hands out copies, to the upload too", () => {
    const { takes, upload } = setup();
    const added = takes.addTake({ durationSeconds: 5 });
    takes.select("t1");
    void takes.uploadTake("t1");
    for (const take of [added, takes.list()[0]!, takes.selected()!, upload.mock.calls[0]![0]]) { take.name = "Mine"; take.trimEndSeconds = 99; }
    expect(find(takes, "t1")).toMatchObject({ name: "Take 1", trimEndSeconds: 5 });
  });

  it("clears the selection when its take is discarded, and only then", () => {
    const { takes } = setup();
    for (let n = 0; n < 3; n++) takes.addTake({ durationSeconds: 5 });
    expect(takes.selected()).toBeUndefined();
    takes.select("t2");
    takes.discard("t1");
    expect(takes.selected()?.id).toBe("t2");
    takes.discard("t2");
    expect(takes.selected()).toBeUndefined();
    expect(takes.list().map((take) => take.id)).toEqual(["t3"]);
  });

  it("refuses ids it does not know", async () => {
    const { takes, upload } = setup();
    takes.addTake({ durationSeconds: 5 });
    takes.discard("t1");
    for (const id of ["t1", "nope"]) {
      const why = `no take with the id "${id}"`;
      expect(() => takes.completeTake(id, { recordedDurationSeconds: 1 })).toThrow(why);
      expect(() => takes.interruptTake(id)).toThrow(why);
      expect(() => takes.select(id)).toThrow(why);
      expect(() => takes.rename(id, "x")).toThrow(why);
      expect(() => takes.setTrim(id, 0, 1)).toThrow(why);
      expect(() => takes.discard(id)).toThrow(why);
      await expect(takes.uploadTake(id)).rejects.toThrow(why);
      await expect(takes.retryUpload(id)).rejects.toThrow(why);
    }
    expect(upload).not.toHaveBeenCalled();
  });

  it("makes its own ids when it is given no way to", () => {
    const takes = new TakeManager({ upload: async () => {} });
    const ids = [takes.beginTake().id, takes.beginTake().id];
    expect(ids[0]).toBeTruthy();
    expect(new Set(ids).size).toBe(2);
  });
});

describe("setTrim", () => {
  it("keeps the trim inside the take", () => {
    const { takes } = setup();
    takes.addTake({ durationSeconds: 8 });
    const trim = (start: number, end: number) => { const take = takes.setTrim("t1", start, end); return [take.trimStartSeconds, take.trimEndSeconds]; };
    expect(trim(1.5, 6.25)).toEqual([1.5, 6.25]);
    expect(trim(-3, 6)).toEqual([0, 6]);
    expect(trim(2, 100)).toEqual([2, 8]);
    expect(trim(-Infinity, Infinity)).toEqual([0, 8]);
    expect(trim(20, 30)).toEqual([8, 8]);
    expect(trim(5, 2)).toEqual([2, 5]);
    expect(() => trim(NaN, 4)).toThrow(RangeError);
    expect(find(takes, "t1")).toMatchObject({ durationSeconds: 8, trimStartSeconds: 2, trimEndSeconds: 5 });
  });
});

describe("uploading", () => {
  it("sends the take and marks it uploaded once it has arrived", async () => {
    const { takes, upload, uploads } = setup();
    takes.addTake({ durationSeconds: 5, mimeType: "audio/mp4" });
    const uploading = takes.uploadTake("t1");
    expect(find(takes, "t1")!.status).toBe("uploading");
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({ id: "t1", mimeType: "audio/mp4", durationSeconds: 5 }));
    uploads[0]!.arrive();
    expect(await uploading).toEqual({ id: "t1", name: "Take 1", status: "uploaded", mimeType: "audio/mp4", durationSeconds: 5, trimStartSeconds: 0, trimEndSeconds: 5 });
    expect(find(takes, "t1")!.status).toBe("uploaded");
  });

  it("keeps the reason when it fails, and drops it when tried again", async () => {
    const { takes, upload, uploads } = setup();
    takes.addTake({ durationSeconds: 5 });
    const first = takes.uploadTake("t1");
    uploads[0]!.fail(new Error("The connection was lost."));
    expect(await first).toMatchObject({ status: "failed", error: "The connection was lost." });
    expect(find(takes, "t1")).toMatchObject({ status: "failed", error: "The connection was lost." });

    const second = takes.retryUpload("t1");
    expect(find(takes, "t1")).toMatchObject({ status: "uploading" });
    expect(find(takes, "t1")).not.toHaveProperty("error");
    uploads[1]!.arrive();
    expect(await second).not.toHaveProperty("error");
    expect(find(takes, "t1")!.status).toBe("uploaded");
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("counts an upload that cannot even start as failed, whatever it throws, and can still try again", async () => {
    const { takes, upload } = setup();
    takes.addTake({ durationSeconds: 5 });
    upload.mockImplementationOnce(() => { throw new Error("No audio for this take."); });
    expect(await takes.uploadTake("t1")).toMatchObject({ status: "failed", error: "No audio for this take." });
    upload.mockImplementationOnce(() => Promise.reject());
    expect(await takes.retryUpload("t1")).toMatchObject({ status: "failed", error: "The upload failed." });
    upload.mockImplementationOnce(async () => {});
    expect((await takes.retryUpload("t1")).status).toBe("uploaded");
  });

  it("sends a take once, however often it is asked to", async () => {
    const { takes, upload, uploads } = setup();
    takes.addTake({ durationSeconds: 5 });
    const asked = [takes.uploadTake("t1"), takes.uploadTake("t1"), takes.retryUpload("t1")];
    uploads[0]!.arrive();
    expect((await Promise.all(asked)).map((take) => take.status)).toEqual(["uploaded", "uploaded", "uploaded"]);
    expect((await takes.uploadTake("t1")).status).toBe("uploaded");
    expect((await takes.retryUpload("t1")).status).toBe("uploaded");
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("finishing late changes its own take and not the selection", async () => {
    const { takes, uploads } = setup();
    for (let n = 0; n < 3; n++) takes.addTake({ durationSeconds: 5 });
    takes.select("t1");
    const first = takes.uploadTake("t1");
    const second = takes.uploadTake("t2");
    takes.select("t3");
    // Edits made while it was on its way stay.
    takes.rename("t1", "Keeper");
    takes.setTrim("t1", 1, 4);
    uploads[1]!.fail(new Error("Too large."));
    await second;
    expect(takes.selected()?.id).toBe("t3");
    expect(takes.list().map((take) => take.status)).toEqual(["uploading", "failed", "local"]);
    uploads[0]!.arrive();
    expect(await first).toMatchObject({ name: "Keeper", trimStartSeconds: 1, trimEndSeconds: 4 });
    expect(takes.selected()).toMatchObject({ id: "t3", status: "local" });
    expect(takes.list().map((take) => [take.name, take.status])).toEqual([["Keeper", "uploaded"], ["Take 2", "failed"], ["Take 3", "local"]]);
  });

  it("does not bring back a take discarded on its way, whether it arrives or fails", async () => {
    for (const end of ["arrive", "fail"] as const) {
      const { deps, upload, uploads } = setup();
      // The worst case: the next take gets the discarded one's id.
      const takes = new TakeManager({ ...deps, createId: () => "same" });
      takes.addTake({ durationSeconds: 5 });
      takes.select("same");
      const uploading = takes.uploadTake("same");
      takes.discard("same");
      const next = takes.addTake({ durationSeconds: 2, name: "Next" });
      uploads[0]![end](new Error("late"));
      expect((await uploading).status).toBe(end === "arrive" ? "uploaded" : "failed");
      expect(takes.list()).toEqual([next]);
      expect(takes.selected()).toBeUndefined();
      expect(upload).toHaveBeenCalledTimes(1);
    }
  });
});

describe("a reload", () => {
  it("brings back the takes, their trims and the selection", async () => {
    const { takes, uploads } = setup();
    takes.beginTake("Intro");
    takes.completeTake("t1", { recordedDurationSeconds: 9, leadInSeconds: 3, mimeType: "audio/webm" });
    takes.setTrim("t1", 0.5, 5.25);
    for (let n = 0; n < 3; n++) takes.addTake({ durationSeconds: 4 });
    const ends = [takes.uploadTake("t2"), takes.uploadTake("t3")];
    uploads[0]!.arrive();
    uploads[1]!.fail(new Error("Too large."));
    await Promise.all(ends);
    takes.beginTake();
    takes.interruptTake("t5");
    takes.select("t2");

    const after = reload(takes);
    expect(after.takes.list()).toEqual(takes.list());
    expect(after.takes.list().map((take) => take.status)).toEqual(["local", "uploaded", "failed", "local", "interrupted"]);
    expect(after.takes.selected()).toEqual(takes.selected());
    expect(reload(setup().takes).takes.list()).toEqual([]);
  });

  it("finds an upload that was under way failed, to be tried again, though it arrives at the page that is gone", async () => {
    const before = setup();
    before.takes.addTake({ durationSeconds: 5 });
    before.takes.select("t1");
    const uploading = before.takes.uploadTake("t1");
    const after = reload(before.takes);
    before.uploads[0]!.arrive();
    await uploading;
    expect(after.takes.selected()).toMatchObject({ id: "t1", status: "failed", error: expect.stringContaining("closed before the upload finished") });
    const again = after.takes.retryUpload("t1");
    after.uploads[0]!.arrive();
    expect((await again).status).toBe("uploaded");
  });

  it("finds a take that was being recorded interrupted, and lets another be recorded", () => {
    const before = setup();
    before.takes.addTake({ durationSeconds: 5 });
    before.takes.beginTake("Cut short");
    const { takes } = reload(before.takes);
    expect(find(takes, "t2")).toMatchObject({ name: "Cut short", status: "interrupted" });
    expect(() => takes.select("t2")).toThrow("cut off");
    // createId counts from t1 again here: the takes that are back must not be written over.
    const another = takes.beginTake();
    expect(takes.list().map((take) => take.name)).toEqual(["Take 1", "Cut short", "Take 3"]);
    expect(new Set(takes.list().map((take) => take.id)).size).toBe(3);
    expect(takes.completeTake(another.id, { recordedDurationSeconds: 2 }).status).toBe("local");
  });

  it("does not take just anything for saved takes", () => {
    for (const json of ["", "{", "null", "{}"]) expect(() => TakeManager.deserialize(json, setup().deps)).toThrow();
  });
});

describe("subscribe", () => {
  it("reports every change, the end of an upload included, until it is stopped", async () => {
    const { takes, uploads } = setup();
    const seen: string[] = [];
    const stop = takes.subscribe(() => seen.push(takes.list().map((take) => take.status).join()));
    takes.beginTake();
    takes.completeTake("t1", { recordedDurationSeconds: 3 });
    const uploading = takes.uploadTake("t1");
    uploads[0]!.arrive();
    await uploading;
    expect(seen).toEqual(["recording", "local", "uploading", "uploaded"]);
    stop();
    takes.discard("t1");
    expect(seen).toHaveLength(4);
  });

  it("lets a listener try again as soon as an upload fails", async () => {
    const { takes, upload } = setup();
    takes.addTake({ durationSeconds: 3 });
    upload.mockImplementationOnce(() => Promise.reject(new Error("Busy."))).mockImplementationOnce(async () => {});
    const retries: Promise<Take>[] = [];
    takes.subscribe(() => { if (find(takes, "t1")?.status === "failed") retries.push(takes.retryUpload("t1")); });
    expect(await takes.uploadTake("t1")).toMatchObject({ status: "failed", error: "Busy." });
    expect((await retries[0]!).status).toBe("uploaded");
    expect(upload).toHaveBeenCalledTimes(2);
  });
});
