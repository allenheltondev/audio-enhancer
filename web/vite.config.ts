import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  // The export plan is the API's own (pure TypeScript in ../api/src), and so is mock mode's off-script detection.
  server: { port: 5173, strictPort: true, fs: { allow: [".", "../api/src"] } },
  test: { include: ["src/**/*.test.ts"] },
});
