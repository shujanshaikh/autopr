import { DRIVE_SANDBOX_DIR } from "@autopr/shared/drive";
import { clampSkillDescription, mergeSkills, parseSkillFrontmatter, SKILL_FILE, type Skill } from "@autopr/shared/skills";
import { Effect } from "effect";

import type { SandboxSession } from "./sandbox/handle";
import { sdkCall } from "./sandbox/sdk-attach";

const MAX_SKILL_HEADER_BYTES = 16 * 1024;

const SKILL_ROOTS = [
  { dir: ".agents/skills", source: "repository" },
  { dir: ".claude/skills", source: "repository" },
  { dir: `${DRIVE_SANDBOX_DIR}/project/skills`, source: "drive" },
  { dir: `${DRIVE_SANDBOX_DIR}/personal/skills`, source: "drive" },
] as const;

const DISCOVER_SCRIPT = [
  `for f in ${SKILL_ROOTS.map(({ dir }) => `${dir}/*/${SKILL_FILE}`).join(" ")}; do`,
  `  [ -f "$f" ] || continue`,
  `  printf '%s\\t%s\\n' "$f" "$(head -c ${MAX_SKILL_HEADER_BYTES} -- "$f" | base64 | tr -d '\\n')"`,
  `done`,
].join("\n");

export function parseDiscoveredSkills(stdout: string): Skill[] {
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

export const discoverSkills = Effect.fn("discoverSkills")(function* (session: SandboxSession) {
  const result = yield* sdkCall(session.sandbox.id, () => session.sdk.run(DISCOVER_SCRIPT, {
    cwd: session.workDir,
    timeoutMs: 30_000,
    maxOutputBytes: 4 * 1024 * 1024,
  }));
  return result.exitCode === 0 && !result.timedOut ? parseDiscoveredSkills(result.stdout) : [];
});
