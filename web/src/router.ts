// A small hash router: "#/" is the track list, "#/tracks/<id>" a track, and "#/login",
// "#/signup" and "#/forgot-password" the sign-in screens.
import { useSyncExternalStore } from "react";
import type { AuthScreen } from "./auth/types";

export type Route = { name: "list" } | { name: "track"; trackId: string } | { name: "auth"; screen: AuthScreen };

export function parseRoute(hash: string): Route {
  const auth = /^#\/(login|signup|forgot-password)\/?$/.exec(hash);
  if (auth) return { name: "auth", screen: auth[1] as AuthScreen };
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
