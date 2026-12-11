import { useSyncExternalStore } from "react";
import { Logo } from "./components/icons";
import { TrackList } from "./components/TrackList";
import { TrackPage } from "./components/TrackPage";
import { parseRoute, useHash } from "./router";
import type { Services } from "./services";

export function App({ services }: { services: Services }) {
  const { api, auth } = services;
  const user = useSyncExternalStore(auth.subscribe, auth.getUser);
  const route = parseRoute(useHash());

  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href="#/"><Logo /> <span>Audio Enhancer</span></a>
        {services.mock && <span className="mock-flag" title="Running against an in-browser fake API">Mock mode</span>}
        <div className="topbar-end">
          {user && (
            <>
              <span className="user-name">{user.name}</span>
              <button className="button quiet" onClick={() => auth.signOut()}>Sign out</button>
            </>
          )}
        </div>
      </header>
      {!user ? (
        <main className="centered">
          <div className="notice-card">
            <h1>Clean up your recordings</h1>
            <p>Upload spoken-word audio, give it studio-style enhancement and follow along with its transcript.</p>
            <button className="button primary" onClick={() => auth.signIn()}>Sign in</button>
          </div>
        </main>
      ) : route.name === "track" ? (
        <TrackPage key={route.trackId} api={api} trackId={route.trackId} />
      ) : (
        <TrackList api={api} />
      )}
    </div>
  );
}
