// A small hash router: "#/" is the track list, "#/tracks/<id>" a track, "#/tracks/<id>/retake/<start>-<end>"
// recording those seconds of it again, "#/record" the recorder ("#/record/<contentId>" to narrate that
// blog post), and "#/login", "#/signup" and "#/forgot-password" the sign-in screens.
import { useSyncExternalStore } from "react";
import type { AuthScreen } from "./auth/types";

export type Route = { name: "list" } | { name: "track"; trackId: string } | { name: "retake"; trackId: string; start: number; end: number }
  | { name: "record"; contentId?: string } | { name: "auth"; screen: AuthScreen };

export function parseRoute(hash: string): Route {
  const auth = /^#\/(login|signup|forgot-password)\/?$/.exec(hash);
  if (auth) return { name: "auth", screen: auth[1] as AuthScreen };
  const record = /^#\/record(?:\/([^/?#]+))?\/?$/.exec(hash);
  if (record) return record[1] ? { name: "record", contentId: decodeURIComponent(record[1]) } : { name: "record" };
  const retake = /^#\/tracks\/([^/?#]+)\/retake\/(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)\/?$/.exec(hash);
  if (retake) return { name: "retake", trackId: decodeURIComponent(retake[1]!), start: Number(retake[2]), end: Number(retake[3]) };
  const match = /^#\/tracks\/([^/?#]+)/.exec(hash);
  return match ? { name: "track", trackId: decodeURIComponent(match[1]!) } : { name: "list" };
}

export const trackHref = (trackId: string) => `#/tracks/${encodeURIComponent(trackId)}`;
/** By time and not by word: proofreading can merge words, which changes their numbers but not their times. */
export const retakeHref = (trackId: string, start: number, end: number) => `${trackHref(trackId)}/retake/${start}-${end}`;
export const recordHref = (contentId?: string) => (contentId ? `#/record/${encodeURIComponent(contentId)}` : "#/record");

const subscribe = (listener: () => void) => {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
};

export function useHash(): string {
  return useSyncExternalStore(subscribe, () => window.location.hash);
}
