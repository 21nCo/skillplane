import { describe, expect, it } from "vitest";
import {
  isWindowsUnwritablePath,
  normalizeBundlePath,
  windowsPathCollisionKey,
} from "./paths.js";

describe("isWindowsUnwritablePath", () => {
  it.each([
    "assets/report.txt:notes",
    "assets/what?.md",
    "assets/a*b",
    "assets/trailing.",
    "assets/trailing /a.txt",
    "assets/CON",
    "assets/aux.txt",
    "assets/nul .tar.gz",
    "assets/com1/a.txt",
    "assets/LPT\u00b9.log",
    "assets/lpt0.txt",
  ])("reports %s, which a bundle may hold", (path) => {
    expect(normalizeBundlePath(path)).toBe(path);
    expect(isWindowsUnwritablePath(path)).toBe(true);
  });

  it.each([
    "SKILL.md",
    "skills/console/SKILL.md",
    "assets/com10.txt",
    "assets/com0",
    "assets/auxiliary/a.con",
    "assets/.hidden",
    "assets/a b.txt",
    "assets/aux\u00a0.txt",
  ])("accepts %s", (path) => {
    expect(isWindowsUnwritablePath(path)).toBe(false);
  });
});

describe("windowsPathCollisionKey", () => {
  it.each([
    ["assets/\u03c3/a", "assets/\u03c2/a"],
    ["assets/\u03a3", "assets/\u03c2"],
    ["assets/\u00c9", "assets/e\u0301"],
  ])("gives %s and %s one key", (left, right) => {
    expect(windowsPathCollisionKey(left)).toBe(windowsPathCollisionKey(right));
  });

  it("keeps names apart that Windows stores separately", () => {
    expect(windowsPathCollisionKey("assets/\u00df")).not.toBe(
      windowsPathCollisionKey("assets/ss"),
    );
  });
});
