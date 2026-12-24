import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";

const sprite = fileURLToPath(new URL("./src/icons/sprite.svg", import.meta.url));

/**
 * Copies the generated icon sprite to `icons/sprite.svg` in a Vite static folder, so it is served at the `spriteUrl`
 * in iconfn.config.json. The Vite configs call it as they load, which covers builds and dev servers.
 */
export function copyIconSprite(staticFolder: URL): void {
  const folder = fileURLToPath(new URL("icons/", staticFolder));
  const target = `${folder}sprite.svg`;
  const contents = readFileSync(sprite);
  if (existsSync(target) && readFileSync(target).equals(contents)) return;
  mkdirSync(folder, { recursive: true });
  // Renamed into place, so a build running in parallel never reads half a file.
  const temporary = `${target}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, contents);
  renameSync(temporary, target);
}
