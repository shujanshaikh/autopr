import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const TEST_FILE = /\.(?:test|spec)\.tsx?$/;
const MOCKS_MODULES = /\bvi\.(?:mock|doMock)\(/;

export const testProjects = (packageDir: string, sourceDir: string) => {
  const mocksModules = readdirSync(path.join(packageDir, sourceDir), { recursive: true, encoding: "utf8" })
    .filter((file) => TEST_FILE.test(file))
    .filter((file) => MOCKS_MODULES.test(readFileSync(path.join(packageDir, sourceDir, file), "utf8")))
    .map((file) => path.posix.join(sourceDir, file.split(path.sep).join("/")));

  return [
    {
      extends: true as const,
      test: { name: "shared-workers", isolate: false, exclude: ["**/node_modules/**", ...mocksModules] },
    },
    { extends: true as const, test: { name: "own-worker", include: mocksModules } },
  ];
};
