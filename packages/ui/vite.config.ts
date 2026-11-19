/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, host: "127.0.0.1", proxy: { "/ws": { target: "ws://127.0.0.1:8001", ws: true }, "/api": "http://127.0.0.1:8001" } },
  test: { exclude: ["e2e/**", "node_modules/**"], environment: "jsdom", setupFiles: ["./test/setup.ts"], globals: false },
});
