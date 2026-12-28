// A small hash router: "#/" is the track list, "#/tracks/<id>" a track, "#/record" the recorder
// ("#/record/<contentId>" to narrate that blog post), and "#/login",
// "#/signup" and "#/forgot-password" the sign-in screens.
import { useSyncExternalStore } from "react";
import type { AuthScreen } from "./auth/types";

export type Route = { name: "list" } | { name: "track"; trackId: string } | { name: "record"; contentId?: string } | { name: "auth"; screen: AuthScreen };

export function parseRoute(hash: string): Route {
  const auth = /^#\/(login|signup|forgot-password)\/?$/.exec(hash);
  if (auth) return { name: "auth", screen: auth[1] as AuthScreen };
  const record = /^#\/record(?:\/([^/?#]+))?\/?$/.exec(hash);
  if (record) return record[1] ? { name: "record", contentId: decodeURIComponent(record[1]) } : { name: "record" };
  const match = /^#\/tracks\/([^/?#]+)/.exec(hash);
  return match ? { name: "track", trackId: decodeURIComponent(match[1]!) } : { name: "list" };
}

export const trackHref = (trackId: string) => `#/tracks/${encodeURIComponent(trackId)}`;
/** Whether the address is a track's retake page, "#/tracks/<id>/retake", which parseRoute reads as the track. */
export const isRetake = (hash: string) => /^#\/tracks\/[^/?#]+\/retake\/?$/.test(hash);
export const recordHref = (contentId?: string) => (contentId ? `#/record/${encodeURIComponent(contentId)}` : "#/record");

const subscribe = (listener: () => void) => {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
};

export function useHash(): string {
  return useSyncExternalStore(subscribe, () => window.location.hash);
}
