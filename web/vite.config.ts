import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  // The editor checks exports with the API's render plan, and mock mode runs its off-script detection (pure TypeScript in ../api/src).
  server: { port: 5173, strictPort: true, fs: { allow: [".", "../api/src"] } },
  test: { include: ["src/**/*.test.ts"] },
});
