import { describe, expect, it } from "vitest";
import { appServices, bookedBaseUrl, bookedPostUrl } from "./booked";

describe("bookedBaseUrl", () => {
  it("is this app's address with booked in place of audio", () => {
    expect(bookedBaseUrl("audio.example.com")).toBe("https://booked.example.com");
    expect(bookedBaseUrl("audio.staging.example.com")).toBe("https://booked.staging.example.com");
  });
  it("is unknown off the shared domain", () => {
    expect(bookedBaseUrl("localhost")).toBeUndefined();
    expect(bookedBaseUrl("d123.cloudfront.net")).toBeUndefined();
  });
  it("can be set outright", () => {
    expect(bookedBaseUrl("localhost", "https://booked.example.com/")).toBe("https://booked.example.com");
    expect(bookedBaseUrl("audio.example.com", "not a url")).toBe("https://booked.example.com");
  });
});

it("links a post to its page in Booked", () => {
  expect(bookedPostUrl("https://booked.example.com", "01ABC/x")).toBe("https://booked.example.com/content/01ABC%2Fx?tab=distribute");
});

it("points the switcher's Booked entry at this deployment's Booked", () => {
  const booked = (base?: string) => appServices(base).find((service) => service.id === "booked")?.href;
  expect(booked("https://booked.staging.example.com")).toBe("https://booked.staging.example.com");
  expect(booked(undefined)).toMatch(/^https:\/\/booked\./);
});
