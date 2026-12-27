import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function findPackage(path) {
  let dir = dirname(path);
  while (dir !== dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      const metadata = JSON.parse(readFileSync(manifest, "utf8"));
      if (metadata.name && metadata.version) return { dir, metadata };
    }
    dir = dirname(dir);
  }
  throw new Error(`No package manifest for bundled input ${path}`);
}

export function bundledLicenseNotices(metafile, packageRoot, repoRoot) {
  const packages = new Map();
  for (const output of Object.values(metafile.outputs)) {
    for (const path of Object.keys(output.inputs)) {
      const { dir, metadata } = findPackage(resolve(packageRoot, path));
      packages.set(dir, metadata);
    }
  }

  const thirdParty = new Set();
  for (const [dir, { name, version, license }] of packages) {
    const path = relative(repoRoot, dir);
    const segments = path.split(sep);
    const isWorkspace =
      !isAbsolute(path) && segments[0] !== ".." && !segments.includes("node_modules");
    if (isWorkspace) {
      const licensePath = join(dir, "LICENSE");
      if (
        license !== "MIT" ||
        !existsSync(licensePath) ||
        !readFileSync(licensePath, "utf8").trim()
      ) {
        throw new Error(
          `Bundled workspace package ${name} must be MIT with its own LICENSE`,
        );
      }
      continue;
    }

    const notices = readdirSync(dir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          /^(?:licen[cs]e|copying|notice|copyright|third[-_ ]party[-_ ]notices?)(?:$|[-_. ])/i.test(
            entry.name,
          ),
      )
      .map((entry) => entry.name)
      .sort()
      .map((file) => ({
        file,
        text: readFileSync(join(dir, file), "utf8").trimEnd(),
      }))
      .filter(({ text }) => text.length > 0);
    // These MIT packages publish without the monorepo's root LICENSE.
    if (
      [
        "@mcpfn/auth@0.1.0",
        "@superfunctions/oauth-core@0.1.1",
        "@superfunctions/oauth-storage@0.1.1",
      ].includes(`${name}@${version}`) &&
      license === "MIT" &&
      !notices.length
    ) {
      notices.push({
        file: "LICENSE",
        text: readFileSync(
          join(packageRoot, "notices/superfunctions-LICENSE"),
          "utf8",
        ).trimEnd(),
      });
    }
    if (
      !notices.some(({ file }) => /^(?:licen[cs]e|copying)(?:$|[-_. ])/i.test(file))
    ) {
      throw new Error(
        `No nonempty license file for bundled dependency ${name}@${version}`,
      );
    }
    thirdParty.add(
      [
        `${name}@${version} (${license ?? "see notices"})`,
        ...notices.map(({ file, text }) => `${file}\n\n${text}`),
      ].join("\n\n"),
    );
  }
  const sortedNotices = [...thirdParty].sort((left, right) => {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  });
  return (
    ["Third-party notices for the Skillplane CLI", ...sortedNotices].join(
      "\n\n---\n\n",
    ) + "\n"
  );
}
