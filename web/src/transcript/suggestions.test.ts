import { expect, test } from "vitest";
import type { Suggestion, Word } from "../api/types";
import { isCut, placeSuggestions, quote } from "./suggestions";

const words: Word[] = Array.from({ length: 30 }, (_, i) => ({ text: `w${i}`, start: i, end: i + 0.6, confidence: 0.9 }));
const s = (start: number, end: number, kind: Suggestion["kind"] = "false_start"): Suggestion => ({ start, end, kind, reason: "why" });

test("suggestions land on the words inside their times, and off-script runs join them in order", () => {
  const placed = placeSuggestions(words, [s(10, 12.6), s(3, 3.6, "stumble")], [0, 1, 11, 12, 13, 20, 21]);
  expect(placed.map((p) => [p.kind, p.first, p.last])).toEqual([
    ["off_script", 0, 1], ["stumble", 3, 3], ["false_start", 10, 12], ["off_script", 20, 21],
  ]);
  expect(placed[1]!.id).toBe("stumble:3.00:3.60");
});

test("a suggestion with no words under it, an unknown kind or an overlap with an earlier one is dropped", () => {
  const odd = [s(100, 101), { ...s(1, 2.6), kind: "rewrite" as never }, s(5, 7.6), s(7, 8.6), s(4, 4)];
  expect(placeSuggestions(words, odd).map((p) => [p.first, p.last])).toEqual([[5, 7]]);
});

test("cut means every word is deleted; long quotes are shortened in the middle", () => {
  const [edit] = placeSuggestions(words, [s(2, 4.6)]);
  expect(isCut(edit!, new Set([2, 3]))).toBe(false);
  expect(isCut(edit!, new Set([2, 3, 4, 9]))).toBe(true);
  expect(quote(words, edit!)).toBe("w2 w3 w4");
  expect(quote(words, placeSuggestions(words, [s(0, 29.6)])[0]!, 4)).toBe("w0 w1 … w28 w29");
});
