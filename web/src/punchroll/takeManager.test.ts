import { describe, expect, it, vi } from "vitest";
import { TakeManager, type Take } from "./takeManager";

/** A manager whose uploads the test ends by hand, in any order. */
function setup() {
  const uploads: { take: Take; finish(): void; fail(error?: unknown): void }[] = [];
  const upload = vi.fn((take: Take) => new Promise<void>((finish, fail) => { uploads.push({ take, finish, fail }); }));
  return { takes: new TakeManager({ upload }), upload, uploads };
}
const byId = (takes: TakeManager, id: string) => takes.list().find((take) => take.id === id);

describe("recording a take", () => {
  it("leaves the lead-in and the cue out of its length and its trim", () => {
    const { takes } = setup();
    const { id } = takes.beginTake("Intro");
    expect(takes.list()).toEqual([{ id, name: "Intro", status: "recording", durationSeconds: 0, trimStartSeconds: 0, trimEndSeconds: 0 }]);
    const done = takes.completeTake(id, { recordedDurationSeconds: 12.5, leadInSeconds: 5, cueSeconds: 1.5, mimeType: "audio/webm" });
    expect(done).toEqual({ id, name: "Intro", status: "local", mimeType: "audio/webm", durationSeconds: 6, trimStartSeconds: 0, trimEndSeconds: 6 });
    expect(takes.list()).toEqual([done]);
  });

  it("keeps the whole recording when nothing came before the take", () => {
    const { takes } = setup();
    expect(takes.completeTake(takes.beginTake().id, { recordedDurationSeconds: 7 })).toMatchObject({ durationSeconds: 7, trimEndSeconds: 7 });
  });

  it("keeps lengths to the millisecond, so 8.2 s less 3.2 s is 5 s", () => {
    const { takes } = setup();
    expect(8.2 - 3 - 0.2).toBeLessThan(5);
    expect(takes.completeTake(takes.beginTake().id, { recordedDurationSeconds: 8.2, leadInSeconds: 3, cueSeconds: 0.2 }))
      .toMatchObject({ durationSeconds: 5, trimEndSeconds: 5 });
  });

  it("is empty, not negative, when it ended during the lead-in", () => {
    const { takes } = setup();
    expect(takes.completeTake(takes.beginTake().id, { recordedDurationSeconds: 3, leadInSeconds: 5, cueSeconds: 1 }))
      .toMatchObject({ durationSeconds: 0, trimStartSeconds: 0, trimEndSeconds: 0 });
  });

  it.each([
    { recordedDurationSeconds: Infinity },
    { recordedDurationSeconds: NaN },
    { recordedDurationSeconds: -1 },
    { recordedDurationSeconds: 5, leadInSeconds: -1 },
    { recordedDurationSeconds: 5, cueSeconds: NaN },
  ])("refuses %o and is still recording", (recorded) => {
    const { takes } = setup();
    const take = takes.beginTake();
    expect(() => takes.completeTake(take.id, recorded)).toThrow(RangeError);
    expect(takes.list()).toEqual([take]);
  });

  it("finishes once", () => {
    const { takes } = setup();
    const { id } = takes.beginTake();
    const done = takes.completeTake(id, { recordedDurationSeconds: 4 });
    expect(() => takes.completeTake(id, { recordedDurationSeconds: 9 })).toThrow("not being recorded");
    expect(() => takes.interruptTake(id)).toThrow("already recorded");
    expect(takes.list()).toEqual([done]);
  });
});

describe("an interrupted recording", () => {
  it("stays listed, can't be completed, and leaves room for another take", () => {
    const { takes } = setup();
    const { id } = takes.beginTake();
    expect(takes.interruptTake(id)).toMatchObject({ id, status: "interrupted", durationSeconds: 0 });
    expect(takes.interruptTake(id).status).toBe("interrupted"); // the recorder may report it more than once
    expect(() => takes.completeTake(id, { recordedDurationSeconds: 4 })).toThrow("not being recorded");
    takes.completeTake(takes.beginTake().id, { recordedDurationSeconds: 4 });
    expect(takes.list().map((take) => take.status)).toEqual(["interrupted", "local"]);
    takes.discard(id);
    expect(takes.list().map((take) => take.name)).toEqual(["Take 2"]);
  });

  it.each(["recording", "interrupted"])("can't be selected or uploaded while %s", async (status) => {
    const { takes, upload } = setup();
    const good = takes.addTake({ durationSeconds: 3 });
    takes.select(good.id);
    const { id } = takes.beginTake();
    if (status === "interrupted") takes.interruptTake(id);
    expect(() => takes.select(id)).toThrow(status);
    await expect(takes.uploadTake(id)).rejects.toThrow(status);
    await expect(takes.retryUpload(id)).rejects.toThrow(status);
    expect(upload).not.toHaveBeenCalled();
    expect(byId(takes, id)!.status).toBe(status);
    expect(takes.selected()).toEqual(good);
  });
});

describe("the list", () => {
  it("numbers takes without a name and never gives a number out twice", () => {
    const { takes } = setup();
    const first = takes.addTake({ durationSeconds: 1 });
    takes.addTake({ name: "Pickup", durationSeconds: 1, mimeType: "audio/mp4" });
    takes.beginTake("  ");
    takes.discard(first.id);
    takes.addTake({ durationSeconds: 1 });
    expect(takes.list().map((take) => take.name)).toEqual(["Pickup", "Take 3", "Take 4"]);
    expect(takes.list()[0]).toMatchObject({ status: "local", mimeType: "audio/mp4", durationSeconds: 1, trimStartSeconds: 0, trimEndSeconds: 1 });
    expect(() => takes.addTake({ durationSeconds: Infinity })).toThrow(RangeError);
    expect(takes.list()).toHaveLength(3);
  });

  it("renames a take, but not to nothing", () => {
    const { takes } = setup();
    const { id } = takes.addTake({ durationSeconds: 1 });
    expect(takes.rename(id, " The good one ").name).toBe("The good one");
    expect(takes.rename(id, " ").name).toBe("The good one");
  });

  it("hands out copies", async () => {
    const takes = new TakeManager({ upload: async (take) => { take.name = "changed"; } });
    const take = takes.addTake({ durationSeconds: 2 });
    takes.select(take.id);
    const given = [take, takes.list()[0]!, takes.selected()!, takes.setTrim(take.id, 0, 2), await takes.uploadTake(take.id)];
    for (const copy of given) copy.name = "changed";
    takes.list().pop();
    expect(takes.list().map((t) => t.name)).toEqual(["Take 1"]);
  });
});

describe("setTrim", () => {
  it.each([
    [2, 8, [2, 8]],
    [-3, 4, [0, 4]],
    [6, 99, [6, 10]],
    [-Infinity, Infinity, [0, 10]],
    [12, 15, [10, 10]],
    [7, 2, [2, 7]], // one handle dragged past the other
    [0.1 + 0.2, 5, [0.3, 5]],
  ])("keeps %d to %d inside a 10 s take", (start, end, [from, to]) => {
    const { takes } = setup();
    const { id } = takes.addTake({ durationSeconds: 10 });
    takes.setTrim(id, start, end);
    expect(takes.list()).toMatchObject([{ durationSeconds: 10, trimStartSeconds: from, trimEndSeconds: to }]);
  });

  it("keeps the trim it has when an end is not a number, as in an emptied field", () => {
    const { takes } = setup();
    const { id } = takes.addTake({ durationSeconds: 10 });
    const trimmed = takes.setTrim(id, 2, 8);
    expect(() => takes.setTrim(id, NaN, 8)).toThrow(RangeError);
    expect(() => takes.setTrim(id, 2, NaN)).toThrow(RangeError);
    expect(takes.list()).toEqual([trimmed]);
  });
});

describe("the selection", () => {
  it("changes only when a take is selected, or the selected one is discarded", () => {
    const { takes } = setup();
    const a = takes.addTake({ durationSeconds: 1 });
    const b = takes.addTake({ durationSeconds: 2 });
    expect(takes.selected()).toBeUndefined();
    expect(takes.select(b.id)).toEqual(b);
    takes.completeTake(takes.beginTake().id, { recordedDurationSeconds: 3 });
    takes.discard(a.id);
    expect(takes.selected()).toEqual(b);
    takes.discard(b.id);
    expect(takes.selected()).toBeUndefined();
    expect(takes.list()).toHaveLength(1);
  });
});

describe("uploading", () => {
  it("sends the take once, however often it is asked for", async () => {
    const { takes, upload, uploads } = setup();
    const { id } = takes.addTake({ durationSeconds: 2 });
    const asked = [takes.uploadTake(id), takes.uploadTake(id), takes.retryUpload(id)];
    expect(byId(takes, id)!.status).toBe("uploading");
    expect(uploads[0]!.take).toMatchObject({ id, name: "Take 1", durationSeconds: 2 });
    uploads[0]!.finish();
    for (const take of await Promise.all(asked)) expect(take).toMatchObject({ id, status: "uploaded" });
    expect((await takes.uploadTake(id)).status).toBe("uploaded");
    expect((await takes.retryUpload(id)).status).toBe("uploaded");
    expect(upload).toHaveBeenCalledOnce();
  });

  it("puts a failure on the take, and a retry sends it again", async () => {
    const { takes, upload, uploads } = setup();
    const { id } = takes.addTake({ durationSeconds: 2 });
    const first = takes.uploadTake(id);
    uploads[0]!.fail(new Error("The connection dropped."));
    expect(await first).toMatchObject({ id, status: "failed", error: "The connection dropped." });
    expect(byId(takes, id)).toMatchObject({ status: "failed", error: "The connection dropped." });

    const again = [takes.retryUpload(id), takes.retryUpload(id)];
    expect(byId(takes, id)!.status).toBe("uploading");
    expect(byId(takes, id)).not.toHaveProperty("error");
    uploads[1]!.finish();
    await Promise.all(again);
    expect(byId(takes, id)!.status).toBe("uploaded");
    expect(byId(takes, id)).not.toHaveProperty("error");
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("always gives a reason, even when the upload throws at once or without one", async () => {
    const reasonFor = async (upload: () => Promise<void>) => {
      const takes = new TakeManager({ upload });
      return (await takes.uploadTake(takes.addTake({ durationSeconds: 1 }).id)).error;
    };
    expect(await reasonFor(() => { throw new Error("No audio for this take."); })).toBe("No audio for this take.");
    expect(await reasonFor(() => Promise.reject("offline"))).toBe("offline");
    expect(await reasonFor(() => Promise.reject())).toBe("The upload failed.");
    expect(await reasonFor(() => Promise.reject(new Error()))).toBe("The upload failed.");
  });

  it("changes only its own take when it ends after the selection moved on", async () => {
    const { takes, uploads } = setup();
    const a = takes.addTake({ name: "A", durationSeconds: 5 });
    const b = takes.addTake({ name: "B", durationSeconds: 6 });
    takes.select(a.id);
    const uploadingA = takes.uploadTake(a.id);
    const uploadingB = takes.uploadTake(b.id);
    takes.select(b.id);
    takes.rename(a.id, "A, second half");
    takes.setTrim(a.id, 1, 4);

    uploads[1]!.fail(new Error("Too slow."));
    await uploadingB;
    expect(byId(takes, a.id)!.status).toBe("uploading");
    uploads[0]!.finish();
    await uploadingA;
    expect(takes.selected()).toMatchObject({ id: b.id, status: "failed", error: "Too slow." });
    expect(byId(takes, a.id)).toEqual({ ...a, name: "A, second half", status: "uploaded", trimStartSeconds: 1, trimEndSeconds: 4 });
  });

  it.each(["finish", "fail"] as const)("does not bring back a take discarded before its upload could %s", async (end) => {
    const { takes, uploads } = setup();
    const kept = takes.addTake({ durationSeconds: 1 });
    const { id } = takes.addTake({ durationSeconds: 2 });
    takes.select(id);
    const uploading = takes.uploadTake(id);
    takes.discard(id);
    uploads[0]![end]();
    await uploading;
    expect(takes.list()).toEqual([kept]);
    expect(takes.selected()).toBeUndefined();
  });

  it("leaves alone a later take that was given the discarded one's id", async () => {
    let finish = () => {};
    const takes = new TakeManager({ upload: () => new Promise((resolve) => { finish = resolve; }), createId: () => "same" });
    takes.addTake({ durationSeconds: 1 });
    const uploading = takes.uploadTake("same");
    takes.discard("same");
    const next = takes.addTake({ durationSeconds: 2 });
    finish();
    await uploading;
    expect(takes.list()).toEqual([next]);
  });
});

describe("after a reload", () => {
  it("brings back the takes, their trims and the selection", async () => {
    const takes = new TakeManager({ upload: async (take) => { if (take.name === "Bad") throw new Error("Refused."); } });
    const good = takes.addTake({ name: "Good", durationSeconds: 9.5, mimeType: "audio/webm" });
    const bad = takes.addTake({ name: "Bad", durationSeconds: 4 });
    takes.addTake({ durationSeconds: 3 });
    takes.setTrim(good.id, 0.5, 8);
    takes.select(good.id);
    await Promise.all([takes.uploadTake(good.id), takes.uploadTake(bad.id)]);

    const restored = TakeManager.deserialize(takes.serialize(), { upload: async () => {} });
    expect(restored.list()).toEqual(takes.list());
    expect(restored.list().map((take) => take.status)).toEqual(["uploaded", "failed", "local"]);
    expect(restored.selected()).toEqual(takes.selected());
    expect(restored.addTake({ durationSeconds: 1 }).name).toBe("Take 4");
    expect(takes.list()).toHaveLength(3);
  });

  it("with nothing selected or listed, brings back just that", () => {
    const restored = TakeManager.deserialize(setup().takes.serialize(), { upload: async () => {} });
    expect(restored.list()).toEqual([]);
    expect(restored.selected()).toBeUndefined();
    expect(restored.beginTake().name).toBe("Take 1");
  });

  it("an upload that was under way has failed and can be retried", async () => {
    const { takes, uploads } = setup();
    const { id } = takes.addTake({ durationSeconds: 2 });
    takes.select(id);
    const uploading = takes.uploadTake(id);
    const saved = takes.serialize();
    const upload = vi.fn(async () => {});
    const restored = TakeManager.deserialize(saved, { upload });
    expect(restored.selected()).toMatchObject({ id, status: "failed", error: expect.stringContaining("before the upload finished") });

    uploads[0]!.finish(); // too late: the restored takes know nothing of it
    await uploading;
    expect(byId(restored, id)!.status).toBe("failed");
    expect(await restored.retryUpload(id)).toMatchObject({ id, status: "uploaded" });
    expect(upload).toHaveBeenCalledOnce();
  });

  it("a recording that was under way was interrupted", async () => {
    const { takes } = setup();
    const { id } = takes.beginTake("Intro");
    const restored = TakeManager.deserialize(takes.serialize(), { upload: async () => {} });
    expect(restored.list()).toEqual([{ ...takes.list()[0], status: "interrupted" }]);
    expect(() => restored.select(id)).toThrow("interrupted");
    await expect(restored.uploadTake(id)).rejects.toThrow("interrupted");
  });

  it("another take gets an id of its own, even from a createId that starts over", () => {
    const counting = () => { let n = 0; return { upload: async () => {}, createId: () => `t${++n}` }; };
    const takes = new TakeManager(counting());
    takes.addTake({ durationSeconds: 1 });
    takes.addTake({ durationSeconds: 2 });
    const restored = TakeManager.deserialize(takes.serialize(), counting());
    restored.addTake({ durationSeconds: 3 });
    expect(restored.list().map((take) => [take.id, take.durationSeconds])).toEqual([["t1", 1], ["t2", 2], ["t3", 3]]);

    const stuck = new TakeManager({ upload: async () => {}, createId: () => "same" });
    stuck.beginTake();
    expect(() => stuck.beginTake()).toThrow("in use");
    expect(stuck.list()).toHaveLength(1);
  });

  it.each(["null", "[]", "{}", '{"version":1}', '{"version":2,"takes":[]}', "takes"])("refuses %s", (json) => {
    expect(() => TakeManager.deserialize(json, { upload: async () => {} })).toThrow();
  });
});

it("refuses an id it does not know", async () => {
  const { takes } = setup();
  const { id } = takes.addTake({ durationSeconds: 1 });
  takes.discard(id);
  for (const gone of [id, "nope"]) {
    expect(() => takes.completeTake(gone, { recordedDurationSeconds: 1 })).toThrow("no take");
    expect(() => takes.interruptTake(gone)).toThrow("no take");
    expect(() => takes.select(gone)).toThrow("no take");
    expect(() => takes.rename(gone, "x")).toThrow("no take");
    expect(() => takes.setTrim(gone, 0, 1)).toThrow("no take");
    expect(() => takes.discard(gone)).toThrow("no take");
    await expect(takes.uploadTake(gone)).rejects.toThrow("no take");
    await expect(takes.retryUpload(gone)).rejects.toThrow("no take");
  }
});
