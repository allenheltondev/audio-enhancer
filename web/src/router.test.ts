import { describe, expect, it } from "vitest";
import { parseRoute, recordHref, retakeHref, trackHref } from "./router";

describe("parseRoute", () => {
  it("finds the page and what it is about", () => {
    expect(parseRoute("")).toEqual({ name: "list" });
    expect(parseRoute(trackHref("a/b c"))).toEqual({ name: "track", trackId: "a/b c" });
    expect(parseRoute(recordHref())).toEqual({ name: "record" });
    expect(parseRoute(recordHref("post 1"))).toEqual({ name: "record", contentId: "post 1" });
    expect(parseRoute("#/login")).toEqual({ name: "auth", screen: "login" });
  });

  it("reads back the passage of a retake to the last decimal", () => {
    expect(parseRoute(retakeHref("a/b c", 2.86, 5.249))).toEqual({ name: "retake", trackId: "a/b c", start: 2.86, end: 5.249 });
    expect(parseRoute(retakeHref("t", 0, 12))).toEqual({ name: "retake", trackId: "t", start: 0, end: 12 });
  });

  it("shows the recording when the passage is not readable", () => {
    for (const passage of ["", "/2.86", "/2.86-", "/-1-4", "/a-b", "/1-2-3"]) {
      expect(parseRoute(`#/tracks/t/retake${passage}`), passage).toEqual({ name: "track", trackId: "t" });
    }
  });
});
