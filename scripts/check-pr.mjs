const title = process.env.PR_TITLE ?? "";
const body = process.env.PR_BODY ?? "";

const problems = [];

if (!/^(feat|fix|perf|refactor|chore|docs|test|build|ci|style|revert)(\([a-z0-9-]+\))?!?: \S/.test(title)) {
  problems.push(`Title "${title}" is not a conventional commit. Write it as "type(scope): what changed, in plain language", e.g. "fix(web): new threads no longer spike CPU".`);
}

if (!/\b(Claude Code|Codex|Cursor|T3 Code|OpenCode|Autopr|Aider|Gemini CLI|Copilot)\b/i.test(body)) {
  problems.push("The description does not say which model and harness did the work. End it with a line such as \"Created with Claude Opus 5.5 in Claude Code.\"");
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
