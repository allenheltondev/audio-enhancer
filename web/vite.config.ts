import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  // The API's off-script detection (in mock mode) and its caption writer (for retakes) run in the browser too:
  // they are pure TypeScript in ../api/src.
  server: { port: 5173, strictPort: true, fs: { allow: [".", "../api/src"] } },
  test: { include: ["src/**/*.test.ts"] },
});
