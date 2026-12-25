// Picks the real API and the shared RSC sign-in, or the in-browser mock, from the build's environment.
import { getFreshIdToken, signOut } from "@readysetcloud/ui/auth";
import { createHttpClient } from "./api/http";
import { ApiError, type ApiClient } from "./api/types";
import { createRscAuth } from "./auth/rsc";
import type { Auth } from "./auth/types";
import { CHECKS, type EditorCheck } from "./inspection/checks";

export interface Services {
  api: ApiClient;
  auth: Auth;
  mock: boolean;
  /** What an inspection of a recording looks for. With none, the track page does not offer one. */
  checks: readonly EditorCheck[];
}

export class ConfigError extends Error {}

export async function loadServices(): Promise<Services> {
  const env = import.meta.env;
  if (env.VITE_MOCK_API === "1") {
    // Only mock builds include the mock and its sample audio.
    const [{ createMockApi }, { createMockAuth }, { mockChecks }] = await Promise.all([
      import("./mock/mockServices"), import("./mock/mockAuth"), import("./mock/mockChecks")]);
    return { api: createMockApi(), auth: createMockAuth(), mock: true, checks: mockChecks };
  }
  const missing = (["VITE_API_URL", "VITE_COGNITO_REGION", "VITE_COGNITO_CLIENT_ID"] as const).filter((name) => !env[name]);
  if (missing.length) throw new ConfigError(`Missing configuration: ${missing.join(", ")}. Copy web/.env.example to web/.env.local and fill it in, or run npm run dev:mock.`);
  const auth = createRscAuth({ region: env.VITE_COGNITO_REGION!, clientId: env.VITE_COGNITO_CLIENT_ID! });
  // The API takes the Cognito ID token, like the rest of Ready, Set, Cloud. getFreshIdToken is what
  // useAuth().getToken calls: it refreshes the token near expiry, and clears the session when that
  // fails for good, which shows the sign-in screen.
  const getToken = async () => {
    const token = await getFreshIdToken();
    if (!token) throw new ApiError(401, "You're signed out. Sign in again to continue.");
    return token;
  };
  // A 401 means the API no longer accepts this session: drop it so the user signs in again.
  const api = createHttpClient(env.VITE_API_URL!.replace(/\/+$/, ""), getToken, () => void signOut());
  return { api, auth, mock: false, checks: CHECKS };
}
