import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { spriteUrl } from "./src/icons/index";

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)));

/** What the build publishes, by URL: the generated sprite, and the licence its artwork has to be distributed with. */
const files = [
  { url: spriteUrl, path: "./src/icons/sprite.svg", type: "image/svg+xml" },
  {
    url: new URL("LICENSE.txt", new URL(spriteUrl, "http://localhost")).pathname,
    path: "./phosphor-license.txt",
    type: "text/plain; charset=utf-8",
  },
];

/** Serves the generated icon sprite at its `spriteUrl` in development and writes it into the browser build. */
export function iconSprite(): Plugin {
  return {
    name: "skillplane-icon-sprite",
    applyToEnvironment: (environment) => environment.name === "client",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const file = files.find(({ url }) => url === request.url?.split("?", 1)[0]);
        if (!file) {
          next();
          return;
        }
        response.setHeader("Content-Type", file.type);
        response.end(read(file.path));
      });
    },
    generateBundle() {
      for (const { url, path } of files)
        this.emitFile({ type: "asset", fileName: url.slice(1), source: read(path) });
    },
  };
}
