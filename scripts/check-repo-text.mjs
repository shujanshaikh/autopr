import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

const allowedMarkdown = [/^README\.md$/, /^AGENTS\.md$/, /^apps\/[^/]+\/README\.md$/, /^docs\/adr\/(README|\d{4}-[a-z0-9-]+)\.md$/];

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter((file) => file && existsSync(join(root, file)));

const markdown = files.filter((file) => /\.(md|mdx|mdc)$/i.test(file) || /(^|\/)(\.cursorrules|CLAUDE\.md|\.cursor\/rules\/.*)$/.test(file));

const problems = markdown
  .filter((file) => !allowedMarkdown.some((pattern) => pattern.test(file)))
  .map((file) => `${file}: plans, research notes and agent scratch stay outside the repository. Decisions go in docs/adr/; anything a tool can check becomes a lint or test.`);

const ignored = (path) => {
  try {
    execFileSync("git", ["check-ignore", "-q", "--no-index", path], { cwd: root });
    return true;
  } catch {
    return false;
  }
};

const repoPath = /(?:^|[\s(`[])((?:apps|packages|docs|scripts|lint|\.github)\/[A-Za-z0-9_./$@-]+?\.[a-z]{2,4})(?=[\s)`\]:,]|$)/gm;

for (const file of markdown.filter((file) => allowedMarkdown.some((pattern) => pattern.test(file)))) {
  const text = readFileSync(join(root, file), "utf8");
  for (const [, cited] of text.matchAll(repoPath)) {
    if (!existsSync(join(root, cited)) && !ignored(cited)) problems.push(`${file}: cites ${cited}, which does not exist. Update or delete the stale text.`);
  }
}

const identifier = /`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)`/g;
const looksLikeCode = (name) => /[a-z][A-Z]|_|\./.test(name) || /^[A-Z][a-z]+[A-Z]/.test(name);
const inSource = (name) => {
  const file = /\.(ts|tsx|mjs|js|json|yml)$/.test(name);
  if (file && files.some((tracked) => tracked === name || tracked.endsWith(`/${name}`))) return true;
  try {
    execFileSync("git", ["grep", "-q", "-F", "-w", file ? name : name.split(".").at(-1), "--", ":!*.md"], { cwd: root });
    return true;
  } catch {
    return false;
  }
};

for (const file of markdown.filter((file) => file === "AGENTS.md" || file.startsWith("docs/adr/"))) {
  const text = readFileSync(join(root, file), "utf8");
  const names = new Set([...text.matchAll(identifier)].map(([, name]) => name).filter(looksLikeCode));
  for (const name of names) {
    if (!inSource(name)) problems.push(`${file}: names \`${name}\`, which no source file contains. Update or delete the stale text.`);
  }
}

const adrs = markdown.filter((file) => /^docs\/adr\/\d{4}-/.test(file)).map((file) => file.slice("docs/adr/".length));
const index = existsSync(join(root, "docs/adr/README.md")) ? readFileSync(join(root, "docs/adr/README.md"), "utf8") : "";
for (const adr of adrs) {
  if (!index.includes(`(${adr})`)) problems.push(`docs/adr/README.md: add ${adr} to the index table.`);
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
