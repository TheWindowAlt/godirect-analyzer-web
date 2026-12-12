import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  // devtools: {
  //   apply: "serve"
  // },
  plugins: [
    solid(),
    VitePWA({
      registerType: "autoUpdate",
      manifest: {
        name: "Go Direct Analyzer",
        short_name: "Go Direct",
        description: "Collect and view Go Direct sensor measurements.",
        start_url: ".",
        display: "standalone",
        background_color: "#0b1020",
        theme_color: "#ff1020",
        icons: [
          {
            src: "/icons/icon-192.png",
            sizes: "192x192",
            type: "image/png"
          },
          {
            src: "/icons/icon-512.png",
            sizes: "512x512",
            type: "image/png"
          }
        ]
      }
    })
  ]
});
