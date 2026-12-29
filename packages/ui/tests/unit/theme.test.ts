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

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, "");
}

function declarations(source: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const match of withoutComments(source).matchAll(/--([\w-]+):\s*([^;]+);/gu)) {
    const [, name, value] = match;
    if (name && value) tokens.set(name, value.trim());
  }
  return tokens;
}

// Both generated stylesheets use the same three root rules, in cascade order.
const paletteRules = new RegExp(
  [
    String.raw`^\s*:root,\s*:root\[data-theme="dark"\]\s*\{([^{}]*)\}`,
    String.raw`@media\s+\(prefers-color-scheme:\s*light\)\s*\{`,
    String.raw`:root:not\(\[data-theme="dark"\]\)\s*\{([^{}]*)\}\s*\}`,
    String.raw`:root\[data-theme="light"\]\s*\{([^{}]*)\}\s*$`,
  ].join(String.raw`\s*`),
  "u",
);

function themeDeclarations(source: string) {
  const rules = paletteRules.exec(withoutComments(source));
  if (!rules) {
    throw new Error("Expected dark, system-light and chosen-light root palette rules");
  }
  const [, dark = "", systemLight = "", chosenLight = ""] = rules;
  return {
    dark: declarations(dark),
    systemLight: declarations(systemLight),
    chosenLight: declarations(chosenLight),
  };
}

function effectivePalettes({
  dark,
  systemLight,
  chosenLight,
}: ReturnType<typeof themeDeclarations>) {
  return {
    dark,
    systemLight: new Map([...dark, ...systemLight]),
    chosenLight: new Map([...dark, ...chosenLight]),
  };
}

function normalizeColor(value: string | undefined): string | undefined {
  // The UIfn scrim is rgb() with fractional alpha; the legacy token is #rrggbbaa.
  return value?.replace(
    /rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)/gu,
    (_, r: string, g: string, b: string, alpha: string) =>
      `#${[Number(r), Number(g), Number(b), Math.round(Number(alpha) * 255)]
        .map((channel) => channel.toString(16).padStart(2, "0"))
        .join("")}`,
  );
}

describe("appearance contract", () => {
  test("ignores commented declarations and imports when checking token parity", () => {
    const source = `
      /* @import "../brand/uifn.css"; */
      :root {
        --sp-color-canvas: var(--uifn-color-surface-canvas);
        /* --sp-color-canvas: var(--skillplane-ui-canvas);
           --sp-color-text: var(--skillplane-ui-text); */
      }
    `;
    expect([...declarations(source)]).toEqual([
      ["sp-color-canvas", "var(--uifn-color-surface-canvas)"],
    ]);
    expect(withoutComments(source)).not.toContain('@import "../brand/uifn.css";');
  });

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
    const brand = await readFile(join(packageRoot, "src/brand/uifn.css"), "utf8");
    const { dark, chosenLight } = effectivePalettes(themeDeclarations(brand));
    for (const tokens of [dark, chosenLight]) {
      const role = (name: string) => tokens.get(`uifn-color-${name}`) ?? "";
      expect(
        contrast(role("surface-canvas"), role("text-primary")),
      ).toBeGreaterThanOrEqual(7);
      expect(
        contrast(role("surface-depth-1"), role("text-muted")),
      ).toBeGreaterThanOrEqual(4.5);
      // Captions and key hints sit on the muted and hover surfaces too.
      for (const surface of [
        "surface-canvas",
        "surface-depth-1",
        "surface-sunken",
        "surface-depth-4",
      ]) {
        expect(
          contrast(role(surface), role("text-subtle")),
          surface,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("UIfn aliases and six legacy exceptions preserve all three palettes", async () => {
    const legacy = themeDeclarations(
      await readFile(join(packageRoot, "src/brand/tokens.css"), "utf8"),
    );
    const uifn = themeDeclarations(
      await readFile(join(packageRoot, "src/brand/uifn.css"), "utf8"),
    );
    // Compare declarations before dark defaults can fill in a missing light override.
    expect(legacy.systemLight.size).toBeGreaterThan(0);
    expect(legacy.systemLight).toEqual(legacy.chosenLight);
    expect(uifn.systemLight.size).toBeGreaterThan(0);
    expect(uifn.systemLight).toEqual(uifn.chosenLight);
    const source = withoutComments(
      await readFile(join(packageRoot, "src/styles/tokens.css"), "utf8"),
    );
    expect(source).toContain('@import "../brand/tokens.css";');
    expect(source).toContain('@import "../brand/uifn.css";');
    const tokens = declarations(source);
    for (const [alias, role] of Object.entries({
      canvas: "surface-canvas",
      surface: "surface-depth-1",
      text: "text-primary",
      "text-muted": "text-muted",
      "text-subtle": "text-subtle",
      accent: "accent-solid",
    })) {
      expect(tokens.get(`sp-color-${alias}`)).toBe(`var(--uifn-color-${role})`);
    }
    const aliases = [...tokens].filter(([, value]) =>
      /^var\(--(?:uifn|skillplane)-/u.test(value),
    );
    expect(aliases).toHaveLength(43);
    expect(
      aliases
        .filter(([, value]) => value.includes("--skillplane-"))
        .map(([name]) => name)
        .sort(),
    ).toEqual([
      "sp-color-danger-hover",
      "sp-color-skeleton",
      "sp-font-size-1",
      "sp-font-size-6",
      "sp-font-size-7",
      "sp-weight-semibold",
    ]);
    const legacyPalettes = effectivePalettes(legacy);
    const uifnPalettes = effectivePalettes(uifn);
    for (const theme of ["dark", "systemLight", "chosenLight"] as const) {
      const palette = legacyPalettes[theme];
      const allTokens = new Map([...palette, ...uifnPalettes[theme]]);
      for (const [alias, value] of aliases) {
        const target = value.slice(6, -1);
        const previous = alias
          .replace(/^sp-color-/u, "skillplane-ui-")
          .replace(/^sp-weight-/u, "skillplane-font-weight-")
          .replace(/^sp-/u, "skillplane-");
        expect(palette.get(previous), previous).toBeDefined();
        expect(normalizeColor(allTokens.get(target)), `${theme}: ${alias}`).toBe(
          normalizeColor(palette.get(previous)),
        );
      }
    }
    expect(source).not.toMatch(/#[\da-f]{3,8}\b/iu);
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
