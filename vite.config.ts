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
    // phone.html is named for its address: the static files serve it at /phone, where QR codes and links point (src/net/wire.ts).
    rollupOptions: { input: { main: "index.html", "phone-controller": "phone.html", practice: "practice.html", calibrate: "calibrate.html" } },
  },
});
