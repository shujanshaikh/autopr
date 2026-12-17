import { SEMANTIC_BRANCH_PREFIXES } from "@autopr/backend/convex/lib/threadWorktree";
import { DEFAULT_USER_PREFERENCES, type GitConventions } from "@autopr/backend/convex/lib/userPreferences";

export const DEFAULT_GIT_CONVENTIONS: GitConventions = {
  commitStyle: DEFAULT_USER_PREFERENCES.commitStyle,
  commitInstructions: DEFAULT_USER_PREFERENCES.commitInstructions,
  branchNaming: DEFAULT_USER_PREFERENCES.branchNaming,
  branchInstructions: DEFAULT_USER_PREFERENCES.branchInstructions,
};

const CONVENTIONAL_TYPES = "feat, fix, refactor, perf, docs, test, build, ci, chore, style, or revert";
const CONVENTIONAL_SUBJECT = `a Conventional Commit prefix, type(optional scope): description, where type is ${CONVENTIONAL_TYPES}, followed by a lowercase imperative description`;

export function effectiveGitConventions(conventions: GitConventions): GitConventions {
  const commitInstructions = conventions.commitInstructions.trim();
  const branchInstructions = conventions.branchInstructions.trim();
  return {
    commitStyle: conventions.commitStyle === "custom" && !commitInstructions ? DEFAULT_GIT_CONVENTIONS.commitStyle : conventions.commitStyle,
    commitInstructions,
    branchNaming: conventions.branchNaming === "custom" && !branchInstructions ? DEFAULT_GIT_CONVENTIONS.branchNaming : conventions.branchNaming,
    branchInstructions,
  };
}

export function branchNamingRules(conventions: GitConventions) {
  if (conventions.branchNaming === "custom") {
    return [
      "- branch follows the user's branch naming instructions below, using lowercase words joined by hyphens, with slashes only between parts.",
      "",
      "User's branch naming instructions:",
      conventions.branchInstructions,
    ];
  }
  if (conventions.branchNaming === "semantic") {
    return [
      `- branch starts with one prefix that describes the work (${SEMANTIC_BRANCH_PREFIXES.join(", ")}), then a slash, then 2-6 short, specific words joined by hyphens.`,
      "- examples: feat/add-search, fix/login-timeout, refactor/auth.",
    ];
  }
  return [
    "- branch describes the requested work in 2-6 short, specific words.",
    "- branch uses plain words without an issue prefix, namespace, random identifier, or punctuation-heavy text.",
  ];
}

export function commitMessageRules(conventions: GitConventions, recentSubjects: string) {
  if (conventions.commitStyle === "custom") {
    return [
      "- subject is a single line of at most 72 characters with no trailing period.",
      "- subject follows the user's commit instructions below.",
      "",
      "User's commit instructions:",
      conventions.commitInstructions,
    ];
  }
  if (conventions.commitStyle === "conventional") {
    return [`- subject uses ${CONVENTIONAL_SUBJECT}, at most 72 characters, with no trailing period.`];
  }
  const recent = recentSubjects.trim();
  return [
    "- subject is concise, at most 72 characters, and has no trailing period.",
    recent
      ? "- subject matches the style of the repository's recent commit subjects below: their prefixes, casing, and tense. If they share no clear style, write an imperative subject."
      : "- subject is imperative.",
    ...(recent ? ["", "Recent commit subjects:", recent] : []),
  ];
}

export function pullRequestRules(conventions: GitConventions, options: { template?: string | undefined; baseSubjects: string }) {
  const hasTemplate = Boolean(options.template?.trim());
  const body = hasTemplate
    ? ["- body follows the repository pull request template.", "- fill relevant sections and remove HTML comments."]
    : conventions.commitStyle === "conventional"
      ? [
          "- body is short: one or two sentences on the problem and the fix, then a few bullets only if they help.",
          "- end the body with a '## Testing' heading listing concrete checks, or 'Not run (not provided)'.",
        ]
      : [
          "- body uses the headings '## Summary' and '## Testing'.",
          "- use short bullets under Summary.",
          "- list concrete checks under Testing, or use 'Not run (not provided)'.",
        ];
  if (conventions.commitStyle === "custom") {
    return [
      "- title is concise, specific, and at most 72 characters.",
      ...body,
      "- the user's instructions below take precedence over the rules above.",
      "",
      "User's commit and pull request instructions:",
      conventions.commitInstructions,
    ];
  }
  if (conventions.commitStyle === "conventional") {
    return [`- title uses ${CONVENTIONAL_SUBJECT}, at most 72 characters.`, ...body];
  }
  const recent = options.baseSubjects.trim();
  return [
    "- title is concise, specific, and at most 72 characters.",
    ...(recent ? ["- title matches the style of the base branch's recent commit subjects below."] : []),
    ...body,
    ...(recent ? ["", "Recent commit subjects on the base branch:", recent] : []),
  ];
}

export function agentGitConventionsNote(conventions: GitConventions) {
  const commit = conventions.commitStyle === "conventional"
    ? "Write commit messages and pull request titles with Conventional Commit prefixes (feat:, fix:, refactor(scope):, and so on), and keep pull request descriptions short."
    : conventions.commitStyle === "custom"
      ? `Write commit messages and pull requests following the user's instructions:\n${conventions.commitInstructions}`
      : undefined;
  const branch = conventions.branchNaming === "semantic"
    ? `Name any branch you create with a prefix that describes the work (${SEMANTIC_BRANCH_PREFIXES.join(", ")}), such as feat/add-search or fix/login-timeout.`
    : conventions.branchNaming === "custom"
      ? `Name any branch you create following the user's instructions:\n${conventions.branchInstructions}`
      : undefined;
  if (!commit && !branch) return undefined;
  return ["The user's Git settings, for when you commit, name a branch, or open a pull request yourself:", commit, branch]
    .filter(Boolean)
    .join("\n");
}
