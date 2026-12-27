import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TakeManager, type Take } from "./takeManager";
import { TakesPanel } from "./TakesPanel";

/** Uploads go by the take's name: one called "slow" never ends and one called "bad" fails. */
const upload = ({ name }: Take) => (name === "slow" ? new Promise<void>(() => {}) : name === "bad" ? Promise.reject(new Error("Too large.")) : Promise.resolve());
/** The panel's markup: its heading with the record button, then one piece for every take. */
const render = (takes: TakeManager) => renderToStaticMarkup(createElement(TakesPanel, { takes, onRecord: () => {} })).split(/(?=<li )/);
/** What can be read in a piece of it, buttons included. */
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
/** Attributes of the inputs of one type, in order. */
const inputs = (markup: string, type: string, ...names: string[]) => [...markup.matchAll(/<input[^>]*>/g)].map(([tag]) => tag)
  .filter((tag) => tag.includes(` type="${type}"`)).map((tag) => names.map((name) => tag.match(new RegExp(` ${name}="([^"]*)"`))?.[1]));

describe("TakesPanel", () => {
  it("asks for a first take, then for another, but not while one is being recorded", () => {
    const takes = new TakeManager({ upload });
    expect(text(render(takes)[0]!)).toMatch(/^Takes Record a take No takes yet/);
    const { id } = takes.beginTake();
    expect(text(render(takes)[0]!)).toBe("Takes Record another take");
    expect(render(takes)[0]).toContain('disabled=""');
    takes.completeTake(id, { recordedDurationSeconds: 2 });
    expect(render(takes)[0]).not.toContain('disabled=""');
  });

  it("shows where each take stands, and offers what applies to it", async () => {
    const takes = new TakeManager({ upload });
    takes.addTake({ durationSeconds: 5 });
    void takes.uploadTake(takes.addTake({ name: "slow", durationSeconds: 5 }).id);
    await takes.uploadTake(takes.addTake({ name: "good", durationSeconds: 5 }).id);
    await takes.uploadTake(takes.addTake({ name: "bad", durationSeconds: 5 }).id);
    takes.interruptTake(takes.beginTake().id);
    takes.beginTake();
    expect(render(takes).slice(1).map(text)).toEqual([
      "0:05.000 Not uploaded Upload Discard Start 0:00.000 End 0:05.000",
      "0:05.000 Uploading Discard Start 0:00.000 End 0:05.000",
      "0:05.000 Uploaded Discard Start 0:00.000 End 0:05.000",
      "0:05.000 Upload failed Retry Discard Start 0:00.000 End 0:05.000 Too large.",
      "Interrupted Discard The recording was cut off before the take was finished. Discard it and record another.",
      "Recording",
    ]);
  });

  it("shows the name, the length and the trim", () => {
    const takes = new TakeManager({ upload });
    const { id } = takes.addTake({ name: "Intro & hook", durationSeconds: 8.237 });
    let [, row] = render(takes);
    expect(inputs(row!, "text", "value")).toEqual([["Intro &amp; hook"]]);
    // The sliders move in hundredths, up to the first one past the end so that the end itself can be reached.
    expect(inputs(row!, "range", "value", "max")).toEqual([["0", "8.24"], ["8.237", "8.24"]]);
    takes.setTrim(id, 1.5, 6);
    [, row] = render(takes);
    expect(text(row!)).toMatch(/^0:08\.237 0:04\.500 Not uploaded/);
    expect(row).toContain('aria-label="0:08.237 recorded, 0:04.500 after trimming"');
    expect(inputs(row!, "range", "value", "aria-valuetext")).toEqual([["1.5", "0:01.500"], ["6", "0:06.000"]]);
  });

  it("marks the take in use, and lets only finished ones be chosen", () => {
    const takes = new TakeManager({ upload });
    takes.addTake({ durationSeconds: 5 });
    takes.select(takes.addTake({ durationSeconds: 5 }).id);
    takes.interruptTake(takes.beginTake().id);
    takes.beginTake();
    expect(render(takes).slice(1).flatMap((row) => inputs(row, "radio", "aria-label", "checked", "disabled"))).toEqual([
      ["Use Take 1", undefined, undefined], ["Use Take 2", "", undefined], ["Use Take 3", undefined, ""], ["Use Take 4", undefined, ""],
    ]);
  });
});
