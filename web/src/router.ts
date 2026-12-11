// A two-route hash router: "#/" is the track list, "#/tracks/<id>" a track.
import { useSyncExternalStore } from "react";

export type Route = { name: "list" } | { name: "track"; trackId: string };

export function parseRoute(hash: string): Route {
  const match = /^#\/tracks\/([^/?#]+)/.exec(hash);
  return match ? { name: "track", trackId: decodeURIComponent(match[1]!) } : { name: "list" };
}

export const trackHref = (trackId: string) => `#/tracks/${encodeURIComponent(trackId)}`;

const subscribe = (listener: () => void) => {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
};

export function useHash(): string {
  return useSyncExternalStore(subscribe, () => window.location.hash);
}
