// The mock's stand-in for the shared RSC auth: the same AuthState shape useAuth() gives, a demo
// user, and no network. Signing out is remembered for the tab, so the signed-out screen can be seen.
import { useSyncExternalStore } from "react";
import { Button } from "@readysetcloud/ui";
import { AuthCard, type AuthState, type IdClaims } from "@readysetcloud/ui/auth";
import type { Auth } from "../auth/types";

const SIGNED_OUT_KEY = "mock.signedOut";
const DEMO: IdClaims = { sub: "mock-user", email: "demo@example.com", given_name: "Demo", family_name: "User" };

export function createMockAuth(): Auth {
  const listeners = new Set<() => void>();
  const set = (signedIn: boolean) => {
    if (signedIn) sessionStorage.removeItem(SIGNED_OUT_KEY);
    else sessionStorage.setItem(SIGNED_OUT_KEY, "1");
    state = snapshot();
    listeners.forEach((listener) => listener());
  };
  const snapshot = (): AuthState => {
    const signedIn = !sessionStorage.getItem(SIGNED_OUT_KEY);
    return {
      signedIn,
      user: signedIn ? DEMO : {},
      getToken: async () => (signedIn ? "mock-id-token" : null),
      signOut: async () => set(false),
    };
  };
  let state = snapshot();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  return {
    Provider: ({ children }) => children,
    useAuth: () => useSyncExternalStore(subscribe, () => state),
    SignIn: ({ onDone }) => (
      <AuthCard title="Sign in" subtitle="Mock mode: no Cognito. Sign in as the demo user to try the app.">
        <Button block onClick={() => { set(true); onDone(); }}>Sign in as {DEMO.email}</Button>
      </AuthCard>
    ),
  };
}
