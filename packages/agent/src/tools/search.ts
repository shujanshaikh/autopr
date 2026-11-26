import { posix } from "node:path";

import type { SandboxCommandResult } from "../sandbox/execute";

/** Shared pieces of the grep and find tools, which run plain grep/find in any sandbox. */
export const SEARCH_COMMAND_TIMEOUT_SECONDS = 60;
export const SKIPPED_DIRECTORIES = [".git", "node_modules"] as const;

export function hasGlobSyntax(pattern: string): boolean {
  return /[*?[]/.test(pattern);
}

/** Splits `exclude` input into bare names or workdir-relative paths. */
export function excludeList(exclude: string | string[] | undefined): string[] {
  const entries = Array.isArray(exclude) ? exclude : (exclude ?? "").split(",");
  return entries
    .map((entry) => entry.trim().replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter(Boolean);
}

/** The search root as `.` or `./relative`, so output paths stay workdir-relative. */
export function relativeSearchScope(workDir: string, scopePath: string | undefined): string {
  if (!scopePath) return ".";
  const relative = posix.relative(workDir, scopePath);
  if (!relative) return ".";
  return relative.startsWith("..") ? scopePath : `./${relative}`;
}

export function searchFailure(toolName: string, result: SandboxCommandResult): Error {
  const detail = (result.stderr || result.output || "").trim().slice(0, 4_000);
  return new Error(
    `${toolName} failed inside the sandbox (exit code ${result.exitCode ?? "unknown"}).${detail ? `\n\n${detail}` : ""}`,
  );
}
