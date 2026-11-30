import { readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "svelte/compiler";
import { describe, expect, test } from "vitest";
import { DENSITIES, ICON_SIZES, THEMES, isDensity, isTheme } from "../../src/theme.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function luminance(hex: string): number {
  const channels = hex
    .slice(1)
    .match(/.{2}/gu)
    ?.map((channel) => Number.parseInt(channel, 16) / 255);
  if (!channels || channels.length !== 3) throw new Error(`Invalid color ${hex}`);
  return channels
    .map((channel) =>
      channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4),
    )
    .reduce((sum, channel, index) => {
      const weight = [0.2126, 0.7152, 0.0722][index] ?? 0;
      return sum + channel * weight;
    }, 0);
}

function contrast(left: string, right: string): number {
  const [bright, dark] = [luminance(left), luminance(right)].sort((a, b) => b - a);
  if (bright === undefined || dark === undefined) {
    throw new Error("Contrast requires two colors");
  }
  return (bright + 0.05) / (dark + 0.05);
}

function declarations(source: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const match of source.matchAll(/--([\w-]+):\s*(#[\da-f]{6});/giu)) {
    const [, name, value] = match;
    if (name && value) tokens.set(name, value);
  }
  return tokens;
}

describe("appearance contract", () => {
  test("publishes closed theme, density, and icon scales", () => {
    expect(THEMES).toEqual(["dark", "light"]);
    expect(DENSITIES).toEqual(["compact", "comfortable"]);
    expect(ICON_SIZES).toEqual({ xs: 12, sm: 14, md: 16, lg: 20, xl: 24 });
    expect(isTheme("dark")).toBe(true);
    expect(isTheme("system")).toBe(false);
    expect(isDensity("comfortable")).toBe(true);
    expect(isDensity("dense")).toBe(false);
  });

  test("text roles meet WCAG AA contrast in both themes", async () => {
    // The colours come from the pinned brand version's tokens.css (scripts/brand.mjs writes src/brand/).
    const brand = await readFile(join(packageRoot, "src/brand/tokens.css"), "utf8");
    const dark = declarations(brand.slice(0, brand.indexOf("@media")));
    const light = declarations(brand.slice(brand.indexOf(':root[data-theme="light"]')));
    // The light palette under the system preference is the same as the one data-theme="light" picks.
    const mediaLight = declarations(
      brand.slice(brand.indexOf("@media"), brand.indexOf(':root[data-theme="light"]')),
    );
    expect(Object.fromEntries(mediaLight)).toEqual(Object.fromEntries(light));
    for (const tokens of [dark, light]) {
      const role = (name: string) => tokens.get(`skillplane-ui-${name}`) ?? "";
      expect(contrast(role("canvas"), role("text"))).toBeGreaterThanOrEqual(7);
      expect(contrast(role("surface"), role("text-muted"))).toBeGreaterThanOrEqual(4.5);
      // Captions and key hints sit on the muted and hover surfaces too.
      for (const surface of ["canvas", "surface", "surface-muted", "surface-hover"]) {
        expect(
          contrast(role(surface), role("text-subtle")),
          surface,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
    // The app's --sp-* roles are the brand's, not colours of their own.
    const source = await readFile(join(packageRoot, "src/styles/tokens.css"), "utf8");
    expect(source).toContain('@import "../brand/tokens.css";');
    for (const name of [
      "canvas",
      "surface",
      "text",
      "text-muted",
      "text-subtle",
      "accent",
    ]) {
      expect(source).toContain(`--sp-color-${name}: var(--skillplane-ui-${name});`);
    }
    expect(declarations(source).size).toBe(0);
  });

  test("every exported component compiles for the browser", async () => {
    const directory = join(packageRoot, "src/components");
    const files = (await readdir(directory))
      .filter((file) => file.endsWith(".svelte"))
      .sort();
    const publicEntryPoint = await readFile(join(packageRoot, "src/index.ts"), "utf8");
    const exportedFiles = [
      ...new Set(
        [...publicEntryPoint.matchAll(/from "\.\/components\/([^"]+\.svelte)"/gu)]
          .map((match) => match[1])
          .filter((file): file is string => file !== undefined),
      ),
    ].sort();
    expect(files).toEqual(exportedFiles);
    for (const file of files) {
      const source = await readFile(join(directory, file), "utf8");
      const output = compile(source, {
        filename: file,
        generate: "client",
        modernAst: true,
      });
      expect(output.js.code.length, file).toBeGreaterThan(100);
      expect(output.warnings, file).toEqual([]);
    }
  });
});
