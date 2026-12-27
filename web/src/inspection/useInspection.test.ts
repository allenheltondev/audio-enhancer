import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient, Cut, Track } from "../api/types";
import { toPcm16, wavHeader } from "../recorder/wav";
import { CHECKS } from "./checks";
import { InspectionRunner, type Check, type Finding } from "./runner";
import { dropOutdated, recordingOf } from "./useInspection";

const silence = (startSeconds: number): Finding => ({ category: "silence", startSeconds, endSeconds: startSeconds + 2 });
const request = { sourceId: "original", revision: "r1", durationSeconds: 60 };

describe("dropOutdated", () => {
  const scanned = async () => {
    const instant: Check = { id: "silence", run: async () => [silence(3)] };
    const runner = new InspectionRunner({ checks: [instant] });
    await runner.start(request);
    return runner;
  };

  it("keeps the results while the source and the edits are the ones scanned", async () => {
    const runner = await scanned();
    dropOutdated(runner, "original", "r1");
    expect(runner.snapshot()).toMatchObject({ state: "done", stale: false, results: { silence: [silence(3)] } });
  });
  it("has nothing to say before the first scan", () => {
    const runner = new InspectionRunner({ checks: [] });
    dropOutdated(runner, "original", "r1");
    expect(runner.snapshot()).toMatchObject({ state: "idle", stale: false });
  });
  it("clears them on an edit", async () => {
    const runner = await scanned();
    dropOutdated(runner, "original", "r2");
    expect(runner.snapshot()).toMatchObject({ state: "idle", revision: "r2", results: {}, stale: true });
  });
  it("clears them when the other source is selected, for good", async () => {
    const runner = await scanned();
    dropOutdated(runner, "enhanced", "r1");
    expect(runner.snapshot()).toMatchObject({ state: "idle", results: {}, stale: true });
    dropOutdated(runner, "original", "r1");
    expect(runner.snapshot()).toMatchObject({ state: "idle", results: {}, stale: true });
  });
  it("stops a scan of the source that was selected before, whose results are late", async () => {
    let finish!: (findings: Finding[]) => void;
    const runner = new InspectionRunner({ checks: [{ id: "silence", run: () => new Promise<Finding[]>((resolve) => { finish = resolve; }) }] });
    const scan = runner.start(request);
    dropOutdated(runner, "enhanced", "r1");
    finish([silence(3)]);
    await scan;
    expect(runner.snapshot()).toMatchObject({ state: "idle", results: {}, stale: true });
  });
});

describe("recordingOf", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  /** Five seconds with a silence from 1 to 4 in the original; the enhanced audio has none. */
  const wav = (silent: boolean) => {
    const pcm = toPcm16(Float32Array.from({ length: 5000 }, (_, i) => (silent && i >= 1000 && i < 4000 ? 0 : 0.3 * Math.sin(i))));
    return new Blob([wavHeader(1000, pcm.byteLength), pcm.buffer as ArrayBuffer]);
  };
  /** Links that work once, as if each had expired by the next scan. */
  function server() {
    let links = 0;
    const files = new Map<string, Blob>();
    const link = (blob: Blob) => { const url = `https://bucket.test/${++links}`; files.set(url, blob); return url; };
    const api = { getTrack: async () => ({ rawUrl: link(wav(true)), enhancedUrl: link(wav(false)) }) as Track } as unknown as ApiClient;
    vi.stubGlobal("fetch", async (url: string) => {
      const blob = files.get(url);
      files.clear();
      return blob ? new Response(blob) : new Response(null, { status: 403 });
    });
    return api;
  }
  function scan(source: "original" | "enhanced", cuts: Cut[], api: ApiClient) {
    const recording = recordingOf(api, "t1", source, cuts);
    const runner = new InspectionRunner({ checks: CHECKS.map((check) => ({ id: check.id, run: (ctx) => check.run(ctx, recording) })) });
    return { runner, first: runner.start({ sourceId: source, revision: "r1", durationSeconds: 5 }) };
  }

  it("reads the selected source, with the edits", async () => {
    expect((await scan("original", [], server()).first).results.silence).toEqual([{ category: "silence", startSeconds: 1, endSeconds: 4 }]);
    expect((await scan("original", [{ start: 1.3, end: 3.7 }], server()).first).summary).toEqual({ total: 0, byCategory: {}, partial: false });
    expect((await scan("enhanced", [], server()).first).summary).toEqual({ total: 0, byCategory: {}, partial: false });
  });
  it("asks for a new link each time, so a scan long after the page was opened works", async () => {
    const { runner, first } = scan("original", [], server());
    await first;
    expect(await runner.start({ sourceId: "original", revision: "r2", durationSeconds: 5 })).toMatchObject({ state: "done", summary: { total: 1 } });
  });
  it("fails when the file is not there or cannot be downloaded", async () => {
    const gone = { getTrack: async () => ({}) as Track } as unknown as ApiClient;
    expect(await scan("enhanced", [], gone).first).toMatchObject({ state: "error" });
    const denied = { getTrack: async () => ({ rawUrl: "https://bucket.test/denied" }) as Track } as unknown as ApiClient;
    server();
    expect(await scan("original", [], denied).first).toMatchObject({ state: "error", failedChecks: CHECKS.map((check) => check.id) });
  });
});
