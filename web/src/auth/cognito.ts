// Cognito hosted UI sign-in: OAuth 2 authorization code flow with PKCE, using fetch and Web Crypto.
// Tokens live in sessionStorage, so they last for the tab and are gone when it closes.
import type { Auth, User } from "./types";

interface Config {
  /** Hosted UI domain, with or without https:// */
  domain: string;
  clientId: string;
  scopes: string;
}

interface Tokens {
  accessToken: string;
  idToken?: string;
  refreshToken?: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

const TOKENS_KEY = "auth.tokens";
const PENDING_KEY = "auth.pending";
const REFRESH_MARGIN_MS = 60_000;

export function createCognitoAuth(config: Config): Auth {
  const base = (/^https?:\/\//.test(config.domain) ? config.domain : `https://${config.domain}`).replace(/\/+$/, "");
  const redirectUri = `${window.location.origin}${window.location.pathname}`;
  const listeners = new Set<() => void>();
  let tokens = load();
  let user = userOf(tokens);
  let refreshing: Promise<string> | undefined;

  function set(next: Tokens | undefined) {
    tokens = next;
    if (next) sessionStorage.setItem(TOKENS_KEY, JSON.stringify(next));
    else sessionStorage.removeItem(TOKENS_KEY);
    user = userOf(next);
    listeners.forEach((listener) => listener());
  }

  async function tokenRequest(params: Record<string, string>): Promise<Tokens> {
    const response = await fetch(`${base}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: config.clientId, ...params }),
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || typeof data.access_token !== "string") {
      throw new Error(`Sign-in failed: ${String(data.error_description ?? data.error ?? response.status)}`);
    }
    return {
      accessToken: data.access_token,
      idToken: typeof data.id_token === "string" ? data.id_token : undefined,
      refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : params.refresh_token,
      expiresAt: Date.now() + Number(data.expires_in ?? 3600) * 1000,
    };
  }

  return {
    async init() {
      const url = new URL(window.location.href);
      const code = url.searchParams.get("code");
      const returnedState = url.searchParams.get("state");
      const error = url.searchParams.get("error_description") ?? url.searchParams.get("error");
      if (!code && !error) return;
      const pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? "null") as { state: string; verifier: string; hash: string } | null;
      sessionStorage.removeItem(PENDING_KEY);
      // Clean the code out of the address bar whatever happens next.
      window.history.replaceState(null, "", `${url.pathname}${pending?.hash ?? ""}`);
      if (error) throw new Error(`Sign-in failed: ${error}`);
      if (!pending || pending.state !== returnedState) throw new Error("Sign-in failed: the response did not match this browser's request. Try again.");
      set(await tokenRequest({ grant_type: "authorization_code", code: code!, redirect_uri: redirectUri, code_verifier: pending.verifier }));
    },
    getUser: () => user,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async getAccessToken() {
      if (!tokens) throw new Error("Not signed in.");
      if (tokens.expiresAt - Date.now() > REFRESH_MARGIN_MS) return tokens.accessToken;
      if (!tokens.refreshToken) { set(undefined); throw new Error("Your session has expired."); }
      refreshing ??= tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refreshToken })
        .then((next) => { set(next); return next.accessToken; })
        .catch((error: unknown) => { set(undefined); throw error; })
        .finally(() => { refreshing = undefined; });
      return refreshing;
    },
    signIn() {
      void (async () => {
        const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
        const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
        const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
        sessionStorage.setItem(PENDING_KEY, JSON.stringify({ state, verifier, hash: window.location.hash }));
        const params = new URLSearchParams({
          response_type: "code", client_id: config.clientId, redirect_uri: redirectUri, scope: config.scopes,
          state, code_challenge: challenge, code_challenge_method: "S256",
        });
        window.location.assign(`${base}/oauth2/authorize?${params}`);
      })();
    },
    signOut() {
      set(undefined);
      const params = new URLSearchParams({ client_id: config.clientId, logout_uri: redirectUri });
      window.location.assign(`${base}/logout?${params}`);
    },
  };
}

function load(): Tokens | undefined {
  try {
    const tokens = JSON.parse(sessionStorage.getItem(TOKENS_KEY) ?? "null") as Tokens | null;
    return tokens ?? undefined;
  } catch {
    return undefined;
  }
}

function userOf(tokens: Tokens | undefined): User | null {
  if (!tokens) return null;
  const claims = decodeJwt(tokens.idToken) ?? decodeJwt(tokens.accessToken) ?? {};
  const name = claims.email ?? claims["cognito:username"] ?? claims.username;
  return { name: typeof name === "string" ? name : "Signed in" };
}

/** Reads a JWT's claims for display only; the API verifies the signature. */
function decodeJwt(token: string | undefined): Record<string, unknown> | undefined {
  try {
    const payload = token?.split(".")[1];
    if (!payload) return undefined;
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(payload.length / 4) * 4, "="));
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(json, (c) => c.charCodeAt(0)))) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
