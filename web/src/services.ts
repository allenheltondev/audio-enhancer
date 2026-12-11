// Picks the real API and Cognito, or the in-browser mock, from the build's environment.
import { createHttpClient } from "./api/http";
import type { ApiClient } from "./api/types";
import { createCognitoAuth } from "./auth/cognito";
import type { Auth } from "./auth/types";

export interface Services {
  api: ApiClient;
  auth: Auth;
  mock: boolean;
}

export class ConfigError extends Error {}

export async function loadServices(): Promise<Services> {
  const env = import.meta.env;
  if (import.meta.env.VITE_MOCK_API === "1") {
    // Only mock builds include the mock and its sample audio.
    const { createMockApi, createMockAuth } = await import("./mock/mockServices");
    return { api: createMockApi(), auth: createMockAuth(), mock: true };
  }
  const missing = ["VITE_API_URL", "VITE_COGNITO_DOMAIN", "VITE_COGNITO_CLIENT_ID"].filter((name) => !env[name]);
  if (missing.length) throw new ConfigError(`Missing configuration: ${missing.join(", ")}. Copy web/.env.example to web/.env.local and fill it in, or run npm run dev:mock.`);
  const auth = createCognitoAuth({
    domain: env.VITE_COGNITO_DOMAIN as string,
    clientId: env.VITE_COGNITO_CLIENT_ID as string,
    scopes: (env.VITE_COGNITO_SCOPES as string | undefined) || "openid email",
  });
  const api = createHttpClient((env.VITE_API_URL as string).replace(/\/+$/, ""), () => auth.getAccessToken(), () => auth.signIn());
  return { api, auth, mock: false };
}
