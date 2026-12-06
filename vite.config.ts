import { defineConfig } from "vite";

// In dev, /api (token exchange + WebSocket relay) is served by `wrangler dev` on :8787.
export default defineConfig({
  server: {
    host: true,
    proxy: {
      "/api": { target: "http://localhost:8787", ws: true },
    },
  },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 1500,
    // The table, the phone controller page (PHONE-CONTROLLER.md), Learn to spin at /practice, and Calibrate at /calibrate.
    // remote.html keeps its name: it is served at /remote, where QR codes and shared links point (src/net/wire.ts).
    rollupOptions: { input: { main: "index.html", "phone-controller": "remote.html", practice: "practice.html", calibrate: "calibrate.html" } },
  },
});
