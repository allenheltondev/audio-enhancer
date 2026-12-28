import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Track } from "../api/types";
import { isRetake, parseRoute } from "../router";
import { RETAKE_RATE } from "./retakeAudio";
import { Retake } from "./RetakePage";
import { RetakeSession } from "./retakeSession";

const words = [{ text: "One.", start: 0, end: 1 }, { text: "Two.", start: 1, end: 3 }, { text: "Three.", start: 3, end: 4 }];
const track = { trackId: "t-1", filename: "Episode.wav", cuts: [], inserts: [] } as unknown as Track;
const quiet = (seconds: number) => new Int16Array(seconds * RETAKE_RATE).fill(100);
const open = () => RetakeSession.open("t-1", quiet(4), words, { load: async () => undefined, save: async () => true, remove: async () => {} });
const show = (session: RetakeSession, edited: Partial<Track> = {}) => renderToStaticMarkup(createElement(Retake, { session, words, track: { ...track, ...edited } }));
/** The page's text, card by card. */
const cards = (html: string) => Object.fromEntries([...html.matchAll(/role="region" aria-label="([^"]+)">(.*?)(?=<div class="card|$)/g)]
  .map(([, name, card]) => [name!, card!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()]));

describe("the retake page", () => {
  it("starts with choosing a passage, and asks for nothing else until there is one", async () => {
    const session = await open();
    expect(Object.keys(cards(show(session)))).toEqual(["Passage"]);
    session.select(1, 3);
    expect(Object.keys(cards(show(session)))).toEqual(["Passage", "Record", "Result"]);
    expect(show(session)).toMatch(/aria-pressed="false">One\.<.*aria-pressed="true">Two\.<.*aria-pressed="false">Three\.</);
    expect(cards(show(session)).Record).toContain("Open the microphone");
  });

  it("compares the takes and says which one is in the recording", async () => {
    const session = await open();
    session.select(1, 3);
    session.addTake(quiet(3), "Two!");
    session.addTake(quiet(1.5), "Two?");
    session.addTake(quiet(2), "Two.");
    expect(cards(show(session)).Result).toContain("The recording is as it was, 4.00 s.");
    session.commit("take-2");
    const { "Take 1": first, "Take 2": second, "Take 3": third, Result: result } = cards(show(session));
    expect(first).toContain("The passage is 2.00 s, this take 3.00 s: 1.00 s longer. Use this take");
    expect(second).toContain("In the recording");
    expect(second).toContain("this take 1.50 s: 0.50 s shorter.");
    expect(second).not.toContain("Use this take");
    expect(third).toContain("this take 2.00 s, the same.");
    expect(result).toContain("Take 2 is in place of the passage: 4.00 s became 3.50 s.");
    expect(result).toContain("Revert to the original");
    expect(result).not.toContain("The edits");
    expect(cards(show(session, { cuts: [{ start: 0, end: 1 }] })).Result).toContain("own page are not in it.");
  });

  it("shows a blocked microphone beside the takes, which stay", async () => {
    const session = await open();
    session.select(1, 3);
    session.addTake(quiet(3), "Two!");
    session.commit("take-1");
    session.permissionDenied("The microphone is blocked.");
    const { Record: record, "Take 1": take, Result: result } = cards(show(session));
    expect(record).toContain("The microphone is blocked. Try again");
    expect(take).toContain("In the recording");
    expect(result).toContain("Take 1 is in place of the passage");
  });

  it("has an address of its own under the track's", () => {
    for (const hash of ["#/tracks/t-1/retake", "#/tracks/t%201/retake/"]) expect([isRetake(hash), parseRoute(hash).name]).toEqual([true, "track"]);
    for (const hash of ["#/tracks/t-1", "#/tracks/retake", "#/record/retake", "#/"]) expect(isRetake(hash)).toBe(false);
  });
});
