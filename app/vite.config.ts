import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    solid(),
    VitePWA({
      injectRegister: false,
      registerType: "autoUpdate",
      manifest: {
        name: "Go Direct Analyzer",
        short_name: "GDX Analyzer",
        description: "Collect and view Go Direct sensor measurements.",
        start_url: ".",
        display: "standalone",
        background_color: "#202326",
        theme_color: "#202326",
        icons: [
          {
            src: "/icon.svg",
            sizes: "any",
            type: "image/svg+xml"
          }
        ]
      }
    })
  ]
});
