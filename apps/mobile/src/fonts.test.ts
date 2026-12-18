import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

const MOBILE_SRC_DIR = path.resolve(import.meta.dirname);
const APP_PATH = path.join(MOBILE_SRC_DIR, "App.tsx");
const DM_SANS_PKG = "@expo-google-fonts/dm-sans";
const EXPECTED_WEIGHTS = [
  { subpath: `${DM_SANS_PKG}/400Regular`, exportName: "DMSans_400Regular", ttf: "DMSans_400Regular.ttf" },
  { subpath: `${DM_SANS_PKG}/500Medium`, exportName: "DMSans_500Medium", ttf: "DMSans_500Medium.ttf" },
  { subpath: `${DM_SANS_PKG}/700Bold`, exportName: "DMSans_700Bold", ttf: "DMSans_700Bold.ttf" },
] as const;

const EXPECTED_SUBPATHS = [
  ...EXPECTED_WEIGHTS.map((weight) => weight.subpath),
  `${DM_SANS_PKG}/useFonts`,
].sort();

const collectSourceFiles = (dir: string): string[] => {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
      continue;
    }
    if ((entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) && !entry.name.endsWith(".test.ts")) {
      files.push(fullPath);
    }
  }
  return files;
};

const extractDmSansSpecifiers = (source: string): string[] => {
  const specifiers: string[] = [];
  const pattern = /(?:from\s+|require\s*\(\s*|import\s*\(\s*)["'](@expo-google-fonts\/dm-sans(?:\/[^"']*)?)["']/g;
  for (const match of source.matchAll(pattern)) {
    const specifier = match[1];
    if (specifier) specifiers.push(specifier);
  }
  return specifiers;
};

describe("DM Sans mobile font imports", () => {
  it("imports only the three used weights and useFonts via subpaths without touching the root barrel", () => {
    const appSource = readFileSync(APP_PATH, "utf8");
    const appSpecifiers = extractDmSansSpecifiers(appSource).sort();
    expect(appSpecifiers).toEqual(EXPECTED_SUBPATHS);

    const rootBarrelImports: string[] = [];
    for (const file of collectSourceFiles(MOBILE_SRC_DIR)) {
      const specifiers = extractDmSansSpecifiers(readFileSync(file, "utf8"));
      for (const specifier of specifiers) {
        if (specifier === DM_SANS_PKG || specifier === `${DM_SANS_PKG}/index` || specifier === `${DM_SANS_PKG}/index.js`) {
          rootBarrelImports.push(`${path.relative(MOBILE_SRC_DIR, file)}: ${specifier}`);
        }
      }
    }
    expect(rootBarrelImports).toEqual([]);
  });

  it("loads every DM Sans fontFamily referenced across mobile screens and components", () => {
    const referencedWeights = new Set<string>();
    const fontFamilyPattern = /fontFamily:\s*["'](DMSans_[A-Za-z0-9_]+)["']/g;
    for (const file of collectSourceFiles(MOBILE_SRC_DIR)) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(fontFamilyPattern)) {
        const family = match[1];
        if (family) referencedWeights.add(family);
      }
    }
    expect([...referencedWeights].sort()).toEqual(
      EXPECTED_WEIGHTS.map((weight) => weight.exportName).sort(),
    );
  });

  it("resolves each subpath module and pulls only the three .ttf assets", () => {
    const requireFromMobile = createRequire(APP_PATH);

    const useFontsPath = requireFromMobile.resolve(`${DM_SANS_PKG}/useFonts`);
    expect(existsSync(useFontsPath)).toBe(true);
    expect(existsSync(useFontsPath.replace(/\.js$/, ".d.ts"))).toBe(true);
    expect(readFileSync(useFontsPath, "utf8")).not.toContain(".ttf");

    const requiredTtfFiles: string[] = [];
    for (const weight of EXPECTED_WEIGHTS) {
      const resolvedPath = requireFromMobile.resolve(weight.subpath);
      expect(existsSync(resolvedPath)).toBe(true);
      expect(existsSync(resolvedPath.replace(/\.js$/, ".d.ts"))).toBe(true);

      const moduleSource = readFileSync(resolvedPath, "utf8");
      expect(moduleSource).toContain(`export const ${weight.exportName}`);

      const ttfMatches = [...moduleSource.matchAll(/require\(\s*["']\.\/([^"']+\.ttf)["']\s*\)/g)].map((m) => m[1]);
      expect(ttfMatches).toEqual([weight.ttf]);

      const ttfPath = path.join(path.dirname(resolvedPath), weight.ttf);
      expect(existsSync(ttfPath)).toBe(true);
      requiredTtfFiles.push(weight.ttf);
    }

    expect(requiredTtfFiles).toEqual([
      "DMSans_400Regular.ttf",
      "DMSans_500Medium.ttf",
      "DMSans_700Bold.ttf",
    ]);
  });
});
