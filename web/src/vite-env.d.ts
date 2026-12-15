/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_COGNITO_REGION?: string;
  readonly VITE_COGNITO_CLIENT_ID?: string;
  readonly VITE_MOCK_API?: string;
  /** The Booked dashboard, when it is not at booked.<this app's domain>. */
  readonly VITE_BOOKED_URL?: string;
}
