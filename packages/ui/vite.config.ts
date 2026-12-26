import tailwindcss from "@tailwindcss/vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";
import { iconSprite } from "./icon-sprite";

export default defineConfig({
  publicDir: "static",
  plugins: [tailwindcss(), svelte(), iconSprite()],
  server: {
    host: "127.0.0.1",
    port: 5702,
    strictPort: true,
  },
});
