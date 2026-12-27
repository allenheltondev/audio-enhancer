// The browser tests in e2e/: the app in mock mode, in a real browser whose microphone plays beeps.
// `npx playwright install chromium` once, then `npm run test:e2e`.
import { defineConfig } from "@playwright/test";

const baseURL = "http://localhost:5174"; // its own port: a dev server on the usual one may be using the real API

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000, // takes are recorded in real time
  use: {
    baseURL,
    launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
  },
  webServer: { command: "npm run dev:mock -- --port 5174", url: baseURL },
});
