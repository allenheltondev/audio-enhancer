import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  // The API's render plan runs in the browser too, and in mock mode its off-script detection (pure TypeScript in ../api/src).
  server: { port: 5173, strictPort: true, fs: { allow: [".", "../api/src"] } },
  test: { include: ["src/**/*.test.ts"] },
});
