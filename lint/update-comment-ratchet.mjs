import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LINT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(LINT_DIR, "..");
const RATCHET_PATH = path.join(LINT_DIR, "comment-ratchet.json");

const args = new Set(process.argv.slice(2));
const isInit = args.has("--init");
const isStats = args.has("--stats");

function measureComments() {
  const result = spawnSync("pnpm", ["exec", "vp", "lint", "--format", "json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      AUTOPR_COMMENT_RATCHET_MEASURE: "1",
    },
  });

  if (result.error) {
    throw result.error;
  }

  const raw = (result.stdout || "").trim();
  const jsonStart = raw.indexOf("{");
  if (jsonStart === -1) {
    throw new Error(`Failed to parse vp lint JSON output:\n${result.stderr || raw}`);
  }

  const parsed = JSON.parse(raw.slice(jsonStart));
  const counts = new Map();
  for (const diag of parsed.diagnostics ?? []) {
    if (diag.code !== "autopr(no-comments)") {
      continue;
    }
    const filename = String(diag.filename).replaceAll("\\", "/");
    counts.set(filename, (counts.get(filename) ?? 0) + 1);
  }
  return counts;
}

function readRatchet() {
  if (!fs.existsSync(RATCHET_PATH)) {
    return {};
  }
  return JSON.parse(fs.readFileSync(RATCHET_PATH, "utf8"));
}

function writeRatchet(entries) {
  const sorted = Object.fromEntries(
    Object.entries(entries)
      .filter(([, count]) => count > 0)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  fs.writeFileSync(RATCHET_PATH, `${JSON.stringify(sorted, null, 2)}\n`, "utf8");
  return sorted;
}

const actual = measureComments();

if (isStats) {
  const byArea = new Map();
  let totalComments = 0;
  for (const [file, count] of actual.entries()) {
    const parts = file.split("/");
    const area = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : "(root)";
    const entry = byArea.get(area) ?? { files: 0, comments: 0 };
    entry.files += 1;
    entry.comments += count;
    byArea.set(area, entry);
    totalComments += count;
  }
  console.log(`Remaining banned comments: ${totalComments} across ${actual.size} files`);
  for (const [area, entry] of [...byArea.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`  ${area}: ${entry.comments} comments (${entry.files} files)`);
  }
  process.exit(0);
}

if (isInit) {
  const written = writeRatchet(Object.fromEntries(actual.entries()));
  const total = Object.values(written).reduce((sum, n) => sum + n, 0);
  console.log(`Initialized ${path.relative(REPO_ROOT, RATCHET_PATH)} with ${total} comments across ${Object.keys(written).length} files.`);
  process.exit(0);
}

const previous = readRatchet();
const violations = [];

for (const [file, count] of actual.entries()) {
  const allowed = typeof previous[file] === "number" ? previous[file] : 0;
  if (count > allowed) {
    violations.push(`${file}: ${count} > allowed ${allowed}`);
  }
}

if (violations.length > 0) {
  console.error("Cannot ratchet upward. Remove excess comments before running ratchet:comments:");
  for (const v of violations) {
    console.error(`  ${v}`);
  }
  process.exit(1);
}

const next = {};
for (const [file, prevAllowed] of Object.entries(previous)) {
  const current = actual.get(file) ?? 0;
  if (current > 0) {
    next[file] = Math.min(prevAllowed, current);
  }
}

const written = writeRatchet(next);
const prevTotal = Object.values(previous).reduce((sum, n) => sum + n, 0);
const nextTotal = Object.values(written).reduce((sum, n) => sum + n, 0);
console.log(
  `Ratcheted ${path.relative(REPO_ROOT, RATCHET_PATH)}: ${prevTotal} -> ${nextTotal} comments (${Object.keys(previous).length} -> ${Object.keys(written).length} files).`,
);
