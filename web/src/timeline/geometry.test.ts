import { describe, expect, it } from "vitest";
import type { Word } from "../api/types";
import {
  MAX_ZOOM, MIN_LABEL_ZOOM, clampLeft, clampZoom, fitZoom, followLeft, preciseTime, rulerLabel, rulerStep, rulerTicks, timeToX, visibleRange,
  visibleWordLabels, xToTime, zoomAt,
} from "./geometry";

describe("time and pixels", () => {
  it("map both ways at a zoom", () => {
    expect(timeToX(2.5, 40)).toBe(100);
    expect(xToTime(100, 40)).toBe(2.5);
    expect(visibleRange({ left: 400, width: 800, zoom: 40 })).toEqual({ start: 10, end: 30 });
  });
  it("fit shows the whole recording, and zoom stays between fit and the maximum", () => {
    expect(fitZoom(1000, 3600)).toBeCloseTo(0.2778, 3);
    expect(clampZoom(0.01, 1000, 3600)).toBeCloseTo(0.2778, 3);
    expect(clampZoom(10_000, 1000, 3600)).toBe(MAX_ZOOM);
    expect(clampZoom(50, 1000, 3600)).toBe(50);
    expect(fitZoom(1000, 1)).toBe(MAX_ZOOM); // a very short clip does not zoom past the maximum
  });
  it("zooming keeps the time under the anchor in place", () => {
    const view = { left: 1000, width: 800, zoom: 40 };
    const anchor = 200; // time 30
    const left = zoomAt(view, 80, anchor, 3600);
    expect(xToTime(left + anchor, 80)).toBeCloseTo(30);
    expect(zoomAt(view, 40, 0, 3600)).toBe(1000);
    expect(zoomAt({ left: 0, width: 800, zoom: 40 }, 20, 400, 3600)).toBe(0); // never negative
  });
  it("scrolling stays inside the content", () => {
    expect(clampLeft(-5, 800, 40, 60)).toBe(0);
    expect(clampLeft(5000, 800, 40, 60)).toBe(1600);
  });
  it("follows the playhead only when it leaves the view", () => {
    const view = { left: 0, width: 800, zoom: 40 };
    expect(followLeft(view, 10, 3600)).toBe(0);
    expect(followLeft(view, 30, 3600)).toBe(1200 - 120); // put 15% in from the left
    expect(followLeft({ ...view, left: 4000 }, 10, 3600)).toBe(400 - 120);
    expect(followLeft(view, 3599, 3600)).toBe(3600 * 40 - 800);
  });
});

describe("ruler", () => {
  it("picks a step that keeps labels apart", () => {
    expect(rulerStep(40)).toBe(2);
    expect(rulerStep(400)).toBe(0.2);
    expect(rulerStep(0.28)).toBe(300);
  });
  it("lists ticks for the visible range, one step beyond each edge", () => {
    const { step, ticks } = rulerTicks(10, 30, 40);
    expect(step).toBe(2);
    expect(ticks[0]).toBe(8);
    expect(ticks[ticks.length - 1]).toBe(32);
    expect(rulerTicks(0, 1, 400).ticks.slice(0, 3)).toEqual([0, 0.2, 0.4]);
  });
  it("labels whole seconds or fractions by step", () => {
    expect(rulerLabel(75, 5)).toBe("1:15");
    expect(rulerLabel(75.5, 0.5)).toBe("1:15.5");
    expect(rulerLabel(0.25, 0.05)).toBe("0:00.25");
    expect(rulerLabel(3725, 60)).toBe("1:02:05");
    expect(preciseTime(62.345)).toBe("1:02.345");
  });
});

describe("visibleWordLabels", () => {
  const words: Word[] = Array.from({ length: 10_000 }, (_, i) => ({ text: `w${i}`, start: i * 0.4, end: i * 0.4 + 0.3 }));
  const measure = (text: string) => text.length * 7;
  it("returns only the words in view", () => {
    const labels = visibleWordLabels(words, 100, 110.01, 100, measure); // 40 px apart: no thinning
    expect(labels[0]!.index).toBe(250);
    expect(labels[labels.length - 1]!.index).toBe(275);
    expect(labels).toHaveLength(26);
    expect(labels[0]!.left).toBe(10000);
  });
  it("includes a word that started before the view but is still being spoken", () => {
    expect(visibleWordLabels(words, 100.1, 101, 100, measure)[0]!.index).toBe(250);
  });
  it("thins out labels that would overlap, and never lays one into the next", () => {
    const labels = visibleWordLabels(words, 0, 400, 10, measure); // 4 px between word starts
    expect(labels.length).toBeLessThan(200);
    for (let k = 1; k < labels.length; k++) {
      expect(labels[k]!.left).toBeGreaterThanOrEqual(labels[k - 1]!.left + labels[k - 1]!.width);
    }
  });
  it("hides labels entirely when zoomed far out, whatever the length of the recording", () => {
    expect(visibleWordLabels(words, 0, 4000, MIN_LABEL_ZOOM / 2, measure)).toEqual([]);
    expect(visibleWordLabels([], 0, 10, 40, measure)).toEqual([]);
  });
});
