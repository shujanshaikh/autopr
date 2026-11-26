import { posix } from "node:path";

import { resolveSandboxPath, type SandboxCommandResult } from "../sandbox/execute";

/** Shared pieces of the grep and find tools, which run plain grep/find in any sandbox. */
export const SEARCH_COMMAND_TIMEOUT_SECONDS = 60;
export const SKIPPED_DIRECTORIES = [".git", "node_modules"] as const;

/** The skipped directories, minus any the scope deliberately points into. */
export function skippedDirectories(scope: string): string[] {
  const components = scope.split("/");
  return SKIPPED_DIRECTORIES.filter((name) => !components.includes(name));
}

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

/**
 * The search root as `.` or `./relative`, so output paths stay workdir-relative.
 * Uses the same normalized lexical path the jail validates, not its canonical
 * path, which differs when the workdir is a symlink, as Instabox's /workspace is.
 */
export function relativeSearchScope(workDir: string, inputPath: string | undefined): string {
  if (!inputPath) return ".";
  const scope = resolveSandboxPath(inputPath, workDir);
  const relative = posix.relative(resolveSandboxPath(".", workDir), scope);
  if (!relative) return ".";
  return relative.startsWith("..") ? scope : `./${relative}`;
}

export function searchFailure(toolName: string, result: SandboxCommandResult): Error {
  const detail = (result.stderr || result.output || "").trim().slice(0, 4_000);
  return new Error(
    `${toolName} failed inside the sandbox (exit code ${result.exitCode ?? "unknown"}).${detail ? `\n\n${detail}` : ""}`,
  );
}
