import type { GithubPullRequestChecksSummary } from "@autopr/backend/convex/lib/gitStatus";

import type { GithubPullRequestChecksView } from "#/lib/github-api";

export interface ThreadPullRequestCheckFailure {
  name: string;
  description: string;
  url?: string;
  summary?: string;
  annotations?: string[];
  logTail?: string;
}

export interface ThreadPullRequestCiContext {
  number: number;
  title: string;
  url: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  headSha: string;
  baseRef: string;
  headRef: string;
  mergeConflicts?: boolean;
  checks: {
    total: number;
    passed: number;
    failed: number;
    pending: number;
    neutral: number;
    truncated: boolean;
  };
  failures: ThreadPullRequestCheckFailure[];
}

const MAX_FAILED_NAMES = 20;
const MAX_SUMMARY_CHARS = 1_500;
const MAX_LOG_TAIL_CHARS = 3_000;
const MAX_FORMATTED_CONTEXT_CHARS = 16_000;
// oxlint-disable-next-line eslint/no-control-regex
const ANSI_ESCAPE_RE = /\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g;
const GITHUB_LOG_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/;

export function summarizePullRequestChecks(result: GithubPullRequestChecksView): GithubPullRequestChecksSummary {
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let neutral = 0;
  const failedNames: string[] = [];

  for (const check of result.checks) {
    if (check.status === "success") {
      passed += 1;
    } else if (check.status === "failure") {
      failed += 1;
      if (failedNames.length < MAX_FAILED_NAMES) failedNames.push(check.name);
    } else if (check.status === "pending") {
      pending += 1;
    } else {
      neutral += 1;
    }
  }

  return {
    headSha: result.headSha,
    total: result.checks.length,
    passed,
    failed,
    pending,
    neutral,
    truncated: result.truncated,
    failedNames,
  };
}

export function cleanCiLogTail(rawLog: string, maxChars = MAX_LOG_TAIL_CHARS): string | undefined {
  const cleanedLines = rawLog
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_ESCAPE_RE, "")
    .split("\n")
    .map((line) => line.replace(GITHUB_LOG_TIMESTAMP_RE, "").trimEnd());

  while (cleanedLines.length > 0 && cleanedLines.at(-1) === "") {
    cleanedLines.pop();
  }
  if (cleanedLines.length === 0) return undefined;

  const selected: string[] = [];
  let length = 0;
  for (let index = cleanedLines.length - 1; index >= 0; index -= 1) {
    const line = cleanedLines[index] ?? "";
    const lineCost = line.length + (selected.length > 0 ? 1 : 0);
    if (length + lineCost > maxChars) {
      if (selected.length === 0) {
        selected.push(line.slice(-maxChars));
      }
      break;
    }
    selected.push(line);
    length += lineCost;
  }

  selected.reverse();
  const tail = selected.join("\n").trim();
  return tail || undefined;
}

export function truncateCiText(value: string | undefined, maxChars = MAX_SUMMARY_CHARS): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

export function formatPullRequestCiContext(ci: ThreadPullRequestCiContext): string {
  const stateLabel = ci.state === "open" && ci.draft ? "draft" : ci.state;
  const counts: string[] = [];
  if (ci.checks.passed > 0) counts.push(`${ci.checks.passed} passed`);
  if (ci.checks.failed > 0) counts.push(`${ci.checks.failed} failed`);
  if (ci.checks.pending > 0) counts.push(`${ci.checks.pending} pending`);
  if (ci.checks.neutral > 0) counts.push(`${ci.checks.neutral} neutral`);

  const lines: string[] = [
    `Pull request: #${ci.number} (${stateLabel}) — ${ci.title}`,
    `URL: ${ci.url}`,
    `Branch: ${ci.headRef} -> ${ci.baseRef} (head SHA: ${ci.headSha.slice(0, 12)})`,
    ci.mergeConflicts ? `Merge status: conflicts with ${ci.baseRef}` : undefined,
    ci.state === "open" || ci.checks.total > 0
      ? `CI checks: ${ci.checks.total === 0 ? "none reported" : counts.join(", ")}${ci.checks.truncated ? " (partial list)" : ""}`
      : undefined,
  ].filter((line): line is string => Boolean(line));

  if (ci.failures.length > 0) {
    lines.push("", "Failing checks:");
    for (const failure of ci.failures) {
      lines.push(`- ${failure.name} (${failure.description})${failure.url ? ` — ${failure.url}` : ""}`);
      if (failure.summary) {
        lines.push(`  Summary: ${failure.summary.replace(/\n+/g, "\n  ")}`);
      }
      if (failure.annotations && failure.annotations.length > 0) {
        lines.push("  Annotations:");
        for (const annotation of failure.annotations) {
          lines.push(`    - ${annotation}`);
        }
      }
      if (failure.logTail) {
        lines.push("  Log tail:");
        for (const logLine of failure.logTail.split("\n")) {
          lines.push(`    ${logLine}`);
        }
      }
    }
    if (ci.checks.failed > ci.failures.length) {
      lines.push(`- ...and ${ci.checks.failed - ci.failures.length} more failing checks.`);
    }
  }

  const formatted = lines.join("\n");
  if (formatted.length <= MAX_FORMATTED_CONTEXT_CHARS) return formatted;
  return `${formatted.slice(0, MAX_FORMATTED_CONTEXT_CHARS - 20).trimEnd()}\n[CI output truncated]`;
}

export function buildFixCiPrompt(pullRequestNumber: number, checkNames: readonly string[]): string {
  const uniqueNames = [...new Set(checkNames.map((name) => name.trim()).filter(Boolean))];
  if (uniqueNames.length === 0) {
    return `Investigate and fix the failing CI checks on PR #${pullRequestNumber}.`;
  }
  if (uniqueNames.length === 1) {
    return `Investigate and fix the failing CI check "${uniqueNames[0]}" on PR #${pullRequestNumber}.`;
  }
  return `Investigate and fix the failing CI checks on PR #${pullRequestNumber}: ${uniqueNames.join(", ")}.`;
}
