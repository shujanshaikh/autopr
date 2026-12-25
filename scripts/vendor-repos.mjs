import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = join(import.meta.dirname, "..");

const repos = [
  {
    dir: "repos/effect",
    url: "https://github.com/Effect-TS/effect.git",
    installed: "packages/shared/node_modules/effect/package.json",
    vendored: "packages/effect/package.json",
    tag: (version) => `effect@${version}`,
  },
];

const readVersion = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8")).version;
  } catch {
    return undefined;
  }
};

const vendor = (repo) => {
  const dir = join(root, repo.dir);
  const version = readVersion(join(root, repo.installed));
  if (!version) {
    console.warn(`vendor-repos: ${repo.installed} not found, skipping ${repo.dir}`);
    return;
  }
  if (readVersion(join(dir, repo.vendored)) === version) return;

  rmSync(dir, { recursive: true, force: true });
  const tag = repo.tag(version);
  const clone = ["-c", "advice.detachedHead=false", "clone", "--quiet", "--depth", "1", "--branch", tag, repo.url, dir];
  const common = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8" });
  if (common.status === 0) {
    const source = join(common.stdout.trimEnd(), "..", repo.dir);
    if (source !== dir && readVersion(join(source, repo.vendored)) === version) {
      const redirect = `url.${pathToFileURL(source).href}.insteadOf=${repo.url}`;
      if (spawnSync("git", ["-c", redirect, ...clone], { stdio: "ignore" }).status === 0) return;
    }
  }

  console.log(`vendor-repos: cloning ${repo.url} at ${tag} into ${repo.dir}`);
  execFileSync("git", clone, { stdio: "inherit" });
};

if (process.env.CI || process.env.AUTOPR_SKIP_VENDOR_REPOS) process.exit(0);

for (const repo of repos) {
  try {
    vendor(repo);
  } catch (error) {
    console.warn(`vendor-repos: could not vendor ${repo.dir}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
