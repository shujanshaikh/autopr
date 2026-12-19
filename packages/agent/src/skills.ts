import { driveSandboxDir } from "@autopr/shared/drive";
import { clampSkillDescription, mergeSkills, parseSkillFrontmatter, SKILL_FILE, type Skill } from "@autopr/shared/skills";
import { Effect } from "effect";

import type { SandboxSession } from "./sandbox/handle";
import { sdkCall } from "./sandbox/sdk-attach";
import { shellQuote } from "./sandbox/shell";

const MAX_SKILL_HEADER_BYTES = 16 * 1024;
const MIN_BATCH_SIZE = 8;

type SkillRoot = { readonly dir: string; readonly source: Skill["source"] };

function skillRoots(driveRoot: string | undefined, pilot = false): SkillRoot[] {
  return [
    { dir: ".agents/skills", source: "repository" },
    { dir: ".claude/skills", source: "repository" },
    ...(driveRoot && pilot ? [{ dir: `${driveSandboxDir(driveRoot, "pilot")}/skills`, source: "drive" as const }] : []),
    ...(driveRoot
      ? [
        { dir: `${driveSandboxDir(driveRoot, "project")}/skills`, source: "drive" as const },
        { dir: `${driveSandboxDir(driveRoot, "personal")}/skills`, source: "drive" as const },
      ]
      : []),
  ];
}

const READ_HEADERS = `const fs = require("fs");
const header = Buffer.alloc(${MAX_SKILL_HEADER_BYTES});
for (const path of fs.readFileSync(0, "latin1").split("\\0")) {
  if (!path) continue;
  let fd, data;
  try {
    fd = fs.openSync(Buffer.from(path, "latin1"), "r");
    let size = 0;
    while (size < header.length) {
      const read = fs.readSync(fd, header, size, header.length - size, null);
      if (!read) break;
      size += read;
    }
    data = header.toString("base64", 0, size);
  } catch {
    data = "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  fs.writeFileSync(1, path + "\\t" + data + "\\n", "latin1");
}`;

const discoverScript = (roots: ReadonlyArray<SkillRoot>) => [
  `files=()`,
  `for f in ${roots.map(({ dir }) => `${shellQuote(dir)}/*/${SKILL_FILE}`).join(" ")}; do`,
  `  [ -f "$f" ] && files+=("$f")`,
  `done`,
  `if (( \${#files[@]} >= ${MIN_BATCH_SIZE} )) && command -v node >/dev/null; then`,
  `  printf '%s\\0' "\${files[@]}" | env -u NODE_OPTIONS node -e ${shellQuote(READ_HEADERS)} && exit 0`,
  `fi`,
  `for f in "\${files[@]}"; do`,
  `  printf '%s\\t%s\\n' "$f" "$(head -c ${MAX_SKILL_HEADER_BYTES} -- "$f" | base64 | tr -d '\\n')"`,
  `done`,
].join("\n");

export function parseDiscoveredSkills(stdout: string, driveRoot?: string, pilot = false): Skill[] {
  const SKILL_ROOTS = skillRoots(driveRoot, pilot);
  const found = new Map<string, Skill[]>();
  for (const line of stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const path = line.slice(0, tab);
    const root = SKILL_ROOTS.find(({ dir }) => path.startsWith(`${dir}/`));
    if (!root) continue;
    const folder = path.slice(root.dir.length + 1, -(SKILL_FILE.length + 1));
    const frontmatter = parseSkillFrontmatter(Buffer.from(line.slice(tab + 1), "base64").toString("utf8"));
    const description = clampSkillDescription(frontmatter.description);
    const name = root.source === "repository" ? frontmatter.name : folder;
    if (!name || /\s/.test(name) || (root.source === "repository" && !description)) continue;
    found.set(root.dir, [...(found.get(root.dir) ?? []), { name, path, source: root.source, ...(description ? { description } : {}) }]);
  }
  return mergeSkills(...SKILL_ROOTS.map(({ dir }) => found.get(dir) ?? []));
}

export const discoverSkills = Effect.fn("discoverSkills")(function* (session: SandboxSession, driveRoot?: string, pilot = false) {
  const result = yield* sdkCall(session.sandbox.id, () => session.sdk.run(discoverScript(skillRoots(driveRoot, pilot)), {
    cwd: session.workDir,
    timeoutMs: 30_000,
    maxOutputBytes: 4 * 1024 * 1024,
  }));
  return result.exitCode === 0 && !result.timedOut ? parseDiscoveredSkills(result.stdout, driveRoot, pilot) : [];
});
