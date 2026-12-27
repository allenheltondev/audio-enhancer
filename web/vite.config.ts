import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  // Pure TypeScript of the API that runs in the browser: the captions of a retake, and off-script detection in mock mode.
  server: { port: 5173, strictPort: true, fs: { allow: [".", "../api/src"] } },
  test: { include: ["src/**/*.test.ts"] },
});
