import { tool } from "ai";
import { z } from "zod";

import { getSandboxContext, type SandboxSessionOptions } from "../sandbox";
import { executeSandboxCommand, resolveJailedSandboxPath, shellQuote } from "../sandbox/execute";
import { clampLimit, MAX_FILE_OUTPUT_CHARS, toTextModelOutput, truncateText } from "./format";
import {
  excludeList,
  relativeSearchScope,
  SEARCH_COMMAND_TIMEOUT_SECONDS,
  skippedDirectories,
  searchFailure,
} from "./search";
import { requireString } from "./validation";

const DEFAULT_GREP_LIMIT = 100;
const MAX_GREP_LIMIT = 500;
const MAX_LINE_CHARS = 800;
const searchFilterSchema = z.string().max(4_096);

const grepInputSchema = z.object({
  pattern: z.string().max(8_192).optional().describe("Required concrete substring, identifier, or regex. Auto-detects regex syntax; wildcard-only match-everything patterns are rejected."),
  path: z
    .string()
    .max(4_096)
    .optional()
    .describe("Optional file or directory to search. Relative paths resolve from the sandbox workdir."),
  glob: searchFilterSchema.optional().describe("Optional file name glob, such as '*.ts'."),
  exclude: z
    .union([searchFilterSchema, z.array(searchFilterSchema).max(100)])
    .optional()
    .describe("Optional file or directory names to skip, such as 'test/,*.min.js' or ['test/', '*.min.js']."),
  mode: z.enum(["auto", "plain", "regex"]).optional().describe("auto uses an extended regex only when the pattern contains regex syntax."),
  ignoreCase: z.boolean().optional().describe("Force case-insensitive matching."),
  caseSensitive: z.boolean().optional().describe("Force case-sensitive matching. By default, a pattern without capitals matches any case."),
  literal: z.boolean().optional().describe("Deprecated alias for mode='plain'."),
  context: z.number().int().min(0).max(10).optional().describe("Number of context lines to include around each match, up to 10."),
  limit: z.number().int().min(1).max(MAX_GREP_LIMIT).optional().describe("Maximum number of matches to return."),
}).refine(
  (input) => !(input.ignoreCase && input.caseSensitive),
  { message: "ignoreCase and caseSensitive cannot both be true." },
);

type GrepInput = z.infer<typeof grepInputSchema>;

export interface GrepLine {
  file: string;
  lineNumber: number;
  text: string;
  isMatch: boolean;
}

/** Builds a recursive GNU grep whose lines are `file\0N:text` (match) or `file\0N-text` (context). */
export function buildGrepCommand(options: {
  pattern: string;
  scope: string;
  regex: boolean;
  ignoreCase: boolean;
  context: number;
  glob?: string;
  exclude: string[];
  maxLines: number;
}): string {
  const flags = [
    "-rnHIZ",
    "--color=never",
    options.regex ? "-E" : "-F",
    options.ignoreCase ? "-i" : "",
    options.context ? `-C ${options.context}` : "",
    // --include must come first: grep keeps files no filter matches unless the first filter is --include.
    options.glob ? `--include=${shellQuote(options.glob)}` : "",
    ...skippedDirectories(options.scope).flatMap((name) => [
      `--exclude-dir=${shellQuote(name)}`,
      // A linked worktree's .git is a file.
      ...(name === ".git" ? ["--exclude=.git"] : []),
    ]),
    ...options.exclude.flatMap((entry) => {
      const name = entry.split("/").pop()!;
      return [`--exclude-dir=${shellQuote(name)}`, `--exclude=${shellQuote(name)}`];
    }),
  ].filter(Boolean);

  // grep exits 1 for no matches and 141 when head closes the pipe early; only 2+ is a failure.
  return [
    `grep ${flags.join(" ")} -e ${shellQuote(options.pattern)} -- ${shellQuote(options.scope)} | head -n ${options.maxLines}`,
    `status=\${PIPESTATUS[0]}`,
    `if [ "$status" -gt 1 ] && [ "$status" -ne 141 ]; then exit "$status"; fi`,
  ].join("; ");
}

export function parseGrepOutput(stdout: string): GrepLine[] {
  const lines: GrepLine[] = [];
  for (const raw of stdout.split("\n")) {
    const separator = raw.indexOf("\0");
    if (separator === -1) continue;
    const rest = /^(\d+)([:-])(.*)$/s.exec(raw.slice(separator + 1));
    if (!rest) continue;
    lines.push({
      file: raw.slice(0, separator).replace(/^\.\//, ""),
      lineNumber: Number(rest[1]),
      text: rest[3]!,
      isMatch: rest[2] === ":",
    });
  }
  return lines;
}

async function executeSandboxGrep(input: GrepInput, sandboxOptions: SandboxSessionOptions) {
  const pattern = requireString(input.pattern, "pattern", "grep");
  if (isWildcardOnlyPattern(pattern)) {
    throw new Error(
      `Pattern "${pattern}" matches everything. grep requires a concrete substring or identifier; use read for a known file or find for file discovery.`,
    );
  }
  const context = await getSandboxContext(sandboxOptions);
  const workDir = context.workDir;
  const scopePath = input.path
    ? await resolveJailedSandboxPath(input.path, { workDir, sandboxOptions })
    : undefined;
  const limit = clampLimit(input.limit, DEFAULT_GREP_LIMIT, MAX_GREP_LIMIT);
  const contextLines = Math.max(0, input.context ?? 0);
  const mode = input.mode ?? (input.literal ? "plain" : "auto");
  const ignoreCase = input.ignoreCase || (!input.caseSensitive && pattern === pattern.toLowerCase());
  // Each match brings its context and a group separator; one extra match reveals that more exist.
  const maxLines = (limit + 1) * (2 * contextLines + 2);
  const search = (regex: boolean) => executeSandboxCommand(buildGrepCommand({
    pattern,
    scope: relativeSearchScope(workDir, input.path),
    regex,
    ignoreCase,
    context: contextLines,
    glob: input.glob,
    exclude: excludeList(input.exclude),
    maxLines,
  }), {
    cwd: workDir,
    timeout: SEARCH_COMMAND_TIMEOUT_SECONDS,
    sandboxOptions,
  });
  let regex = mode === "regex" || (mode === "auto" && /[.*+?^${}()|[\]\\]/.test(pattern));
  let result = await search(regex);
  // In auto mode, a fragment such as `createAgent(` is not a valid regex: match it literally.
  // A timeout is an operational failure, so it is reported rather than retried.
  if (result.exitCode !== 0 && !result.timedOut && regex && mode === "auto") {
    regex = false;
    result = await search(false);
  }
  if (result.exitCode !== 0) throw searchFailure("grep", result);

  const parsed = parseGrepOutput(result.stdout ?? "");
  const { lines, matches, hasMore } = keepFirstMatches(parsed, limit);
  const body = truncateText(formatGrepOutput(lines), MAX_FILE_OUTPUT_CHARS);
  const notice = hasMore || body.truncated
    ? "\n\n[More matches exist than were shown. Narrow the pattern, path, or glob.]"
    : "";

  return {
    content:
      `Search root: ${workDir}\n` +
      (scopePath ? `Scope: ${scopePath}\n` : "") +
      `Pattern: ${pattern}\n` +
      `Mode: ${regex ? "regex" : "plain"}${ignoreCase ? ", ignore case" : ""}${input.glob ? `\nGlob: ${input.glob}` : ""}\n` +
      `Matches shown: ${matches}\n\n` +
      body.text +
      notice,
    details: {
      path: workDir,
      scope: scopePath,
      pattern,
      glob: input.glob,
      mode: regex ? "regex" : "plain",
      ignoreCase,
      matches,
      hasMore: hasMore || body.truncated,
      truncated: body.truncated,
    },
  };
}

/** Keeps the first `limit` matches and the context lines before the next one. */
function keepFirstMatches(lines: GrepLine[], limit: number) {
  let matches = 0;
  for (const [index, line] of lines.entries()) {
    if (!line.isMatch) continue;
    if (matches === limit) return { lines: lines.slice(0, index), matches, hasMore: true };
    matches += 1;
  }
  return { lines, matches, hasMore: false };
}

function isWildcardOnlyPattern(pattern: string): boolean {
  const trimmed = pattern.trim();
  const hasRegexSyntax = /[.*+?^${}()|[\]\\]/.test(trimmed);
  if (!trimmed || !hasRegexSyntax) {
    return false;
  }

  return /^(?:[.^$]*(?:[.][*+?]|\*|\+)[.^$]*|[.^$\s]*|\.\*\??|\.\*[+?]?|\.\+\??|\.|\*|\?)$/.test(
    trimmed,
  );
}

function formatGrepOutput(lines: GrepLine[]): string {
  if (lines.length === 0) return "No matches found.";

  const output: string[] = [];
  let currentFile = "";
  let previousLine = 0;
  for (const line of lines) {
    if (line.file !== currentFile) {
      if (output.length > 0) output.push("");
      currentFile = line.file;
      output.push(currentFile);
    } else if (line.lineNumber > previousLine + 1) {
      output.push("--");
    }
    previousLine = line.lineNumber;
    output.push(`${line.lineNumber}${line.isMatch ? ":" : "-"} ${truncateLine(line.text)}`);
  }
  return output.join("\n");
}

function truncateLine(line: string): string {
  if (line.length <= MAX_LINE_CHARS) {
    return line;
  }

  return `${line.slice(0, MAX_LINE_CHARS)} ...`;
}

export function createSandboxGrepTool(sandboxOptions: SandboxSessionOptions) {
  return tool({
    title: "grep",
    description:
      "Search workspace file contents with grep, with bounded line/context output. Use a concrete substring, identifier, or intentional regex to locate behavior before editing; use read instead of wildcard-only patterns to inspect a known file. Skips binary files, and .git and node_modules unless the path points into them. Scoped paths are canonicalized through the workspace jail. Read-only and safe to retry.",
    inputSchema: grepInputSchema,
    toModelOutput: ({ output }) => toTextModelOutput(output),
    execute: (input) => executeSandboxGrep(input, sandboxOptions),
  });
}

export const createDaytonaGrepTool = createSandboxGrepTool;
