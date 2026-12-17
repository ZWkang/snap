import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

export default defineConfig({
  main: {
    build: {
      externalizeDeps: {
        exclude: ["@snap/core", "jsqr"],
      },
    },
  },
  preload: {
    build: {
      externalizeDeps: false,
      rollupOptions: {
        output: {
          format: "cjs",
          entryFileNames: "[name].cjs",
        },
      },
    },
  },
  renderer: {
    resolve: {
      alias: {
        "@": resolve("src/renderer/src"),
      },
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve("src/renderer/index.html"),
          overlay: resolve("src/renderer/overlay.html"),
          pin: resolve("src/renderer/pin.html"),
          preview: resolve("src/renderer/preview.html"),
          guide: resolve("src/renderer/guide.html"),
          settings: resolve("src/renderer/settings.html"),
          recordingBorder: resolve("src/renderer/recording-border.html"),
          recordingHud: resolve("src/renderer/recording-hud.html"),
          scrollHud: resolve("src/renderer/scroll-hud.html"),
        },
      },
    },
    plugins: [react(), tailwindcss()],
  },
});
