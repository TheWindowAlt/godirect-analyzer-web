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
      injectRegister: false,
      registerType: "autoUpdate",
      manifest: {
        name: "GoDirect Analyzer",
        short_name: "GDA",
        description: "Collect and view GoDirect sensor measurements.",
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
