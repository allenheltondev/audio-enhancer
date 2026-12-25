import { useEffect } from "react";
import { AppNav, Badge, Container } from "@readysetcloud/ui";
import { RecordPage } from "./components/RecordPage";
import { TrackList, forgetTracks } from "./components/TrackList";
import { TrackPage } from "./components/TrackPage";
import { CapturePanel } from "./punchroll/CapturePanel";
import { appServices, bookedBaseUrl } from "./booked";
import { parseRoute, useHash } from "./router";
import type { Services } from "./services";

const services = appServices(bookedBaseUrl(location.hostname, import.meta.env.VITE_BOOKED_URL));

export function App({ services: { api, auth, mock, checks } }: { services: Services }) {
  const { signedIn, user, signOut } = auth.useAuth();
  const route = parseRoute(useHash());
  const name = [user.given_name, user.family_name].filter(Boolean).join(" ") || undefined;

  // Signed in on a sign-in screen (just now, or from another tab or RSC app): go to the recordings.
  useEffect(() => { if (signedIn && route.name === "auth") location.replace("#/"); }, [signedIn, route.name]);
  useEffect(() => { if (!signedIn) forgetTracks(); }, [signedIn]);

  return (
    <>
      <AppNav appName="Audio Enhancer" homeHref="#/" currentServiceId="audio-enhancer" services={services}
        navItems={[{ id: "recordings", label: "Recordings", href: "#/", active: signedIn && route.name === "list" }]}
        authState={signedIn ? "authenticated" : "anonymous"}
        user={signedIn ? { name, email: user.email } : undefined}
        signInAction={{ label: "Sign in", href: "#/login" }}
        signUpAction={{ label: "Create account", href: "#/signup" }}
        onSignOut={() => void signOut()}
        actions={mock && <Badge variant="warning" title="Running against an in-browser fake API">Mock</Badge>} />
      {!signedIn ? (
        <Container className="py-10 sm:py-16">
          {/* Off the sign-in screens the hash is kept, so signing in lands where the link pointed. */}
          <auth.SignIn screen={route.name === "auth" ? route.screen : "login"}
            onDone={() => { if (route.name === "auth") location.replace("#/"); }} />
        </Container>
      ) : route.name === "track" ? (
        <TrackPage key={route.trackId} api={api} trackId={route.trackId} checks={checks} />
      ) : route.name === "record" ? (
        <RecordPage key={route.contentId ?? ""} api={api} contentId={route.contentId} />
      ) : route.name === "punchroll" ? (
        <Container className="page"><h1 className="page-title">Punch and roll take</h1><CapturePanel /></Container>
      ) : (
        <TrackList api={api} />
      )}
    </>
  );
}
