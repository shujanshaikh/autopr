import { tool } from "ai";
import { z } from "zod";

import { getSandboxContext, type SandboxSessionOptions } from "../sandbox";
import { executeSandboxCommand, resolveJailedSandboxPath, shellQuote } from "../sandbox/execute";
import { clampLimit, MAX_FILE_OUTPUT_CHARS, toTextModelOutput, truncateText } from "./format";
import {
  excludeList,
  hasGlobSyntax,
  relativeSearchScope,
  SEARCH_COMMAND_TIMEOUT_SECONDS,
  skippedDirectories,
  searchFailure,
} from "./search";
import { requireString } from "./validation";

const DEFAULT_FIND_LIMIT = 200;
const MAX_FIND_LIMIT = 1000;
const searchFilterSchema = z.string().max(4_096);

const findInputSchema = z.object({
  pattern: z
    .string()
    .max(4_096)
    .optional()
    .describe("Name or path to find. A plain word matches names containing it, case-insensitively. A glob such as '*.ts' matches names; a glob with '/' such as 'src/**/*.test.ts' matches paths."),
  path: z
    .string()
    .max(4_096)
    .optional()
    .describe("Optional directory to search in. Relative paths resolve from the sandbox workdir."),
  exclude: z
    .union([searchFilterSchema, z.array(searchFilterSchema).max(100)])
    .optional()
    .describe("Optional names or paths to skip, such as 'test/,*.min.js' or ['test/', '*.min.js']."),
  type: z.enum(["file", "directory", "any"]).optional().describe("What to match. Defaults to file."),
  limit: z.number().int().min(1).max(MAX_FIND_LIMIT).optional().describe("Maximum number of matches to return."),
});

type FindInput = z.infer<typeof findInputSchema>;

/** Builds a `find` command whose output is one workdir-relative path per line. */
export function buildFindCommand(options: {
  pattern: string;
  scope: string;
  exclude: string[];
  type: "file" | "directory" | "any";
  limit: number;
}): string {
  const prunes = [
    ...skippedDirectories(options.scope).map((name) => `-name ${shellQuote(name)}`),
    ...options.exclude.map((entry) => entry.includes("/")
      ? `-path ${shellQuote(`./${entry}`)}`
      : `-name ${shellQuote(entry)}`),
  ];
  const typeTest = options.type === "file" ? "-type f" : options.type === "directory" ? "-type d" : "";
  const path = options.pattern.replace(/^\.?\//, "");
  const nameTest = options.pattern.includes("/")
    ? hasGlobSyntax(path)
      ? `-path ${shellQuote(`./${path.replace(/\*\*\//g, "*")}`)}`
      : `-ipath ${shellQuote(`*${path}*`)}`
    : hasGlobSyntax(options.pattern)
      ? `-name ${shellQuote(options.pattern)}`
      : `-iname ${shellQuote(`*${options.pattern}*`)}`;

  // find exits 141 when head closes the pipe at the limit.
  return [
    [
      `find -H ${shellQuote(options.scope)} -mindepth 1 ${prunes.length ? `\\( ${prunes.join(" -o ")} \\) -prune -o ` : ""}${typeTest} ${nameTest} -print`,
      `sed 's|^\\./||'`,
      `head -n ${options.limit + 1}`,
    ].join(" | "),
    `status=\${PIPESTATUS[0]}`,
    `if [ "$status" -ne 0 ] && [ "$status" -ne 141 ]; then exit "$status"; fi`,
  ].join("; ");
}

async function executeSandboxFind(input: FindInput, sandboxOptions: SandboxSessionOptions) {
  const pattern = requireString(input.pattern, "pattern", "find").trim();
  const context = await getSandboxContext(sandboxOptions);
  const workDir = context.workDir;
  const scopePath = input.path
    ? await resolveJailedSandboxPath(input.path, { workDir, sandboxOptions })
    : undefined;
  const limit = clampLimit(input.limit, DEFAULT_FIND_LIMIT, MAX_FIND_LIMIT);
  const command = buildFindCommand({
    pattern,
    scope: relativeSearchScope(workDir, input.path),
    exclude: excludeList(input.exclude),
    type: input.type ?? "file",
    limit,
  });
  const result = await executeSandboxCommand(command, {
    cwd: workDir,
    timeout: SEARCH_COMMAND_TIMEOUT_SECONDS,
    sandboxOptions,
  });
  const found = (result.stdout ?? "").split("\n").filter((line) => line.trim());
  // Unreadable subdirectories or a timeout end find after some matches: show them as incomplete.
  if (result.exitCode !== 0 && found.length === 0) throw searchFailure("find", result);
  const hasMore = found.length > limit || result.exitCode !== 0;
  const matches = found.slice(0, limit).sort();
  const header =
    `Search root: ${workDir}\n` +
    (scopePath ? `Scope: ${scopePath}\n` : "") +
    `Pattern: ${pattern}\n`;

  if (matches.length === 0) {
    return {
      content: `${header}\nNo files matched.`,
      details: { path: workDir, scope: scopePath, pattern, matches: 0, hasMore: false, truncated: false },
    };
  }

  const body = truncateText(matches.join("\n"), MAX_FILE_OUTPUT_CHARS);
  const notice = result.exitCode !== 0
    ? `\n\n[find stopped before finishing (exit code ${result.exitCode ?? "unknown"}), so results may be incomplete.]`
    : hasMore || body.truncated
      ? `\n\n[More matches exist than were shown. Narrow the pattern or path.]`
      : "";

  return {
    content: `${header}Matches shown: ${matches.length}\n\n${body.text}${notice}`,
    details: {
      path: workDir,
      scope: scopePath,
      pattern,
      matches: matches.length,
      hasMore: hasMore || body.truncated,
      truncated: body.truncated,
    },
  };
}

export function createSandboxFindTool(sandboxOptions: SandboxSessionOptions) {
  return tool({
    title: "find",
    description:
      "Find files or directories in the selected sandbox by name or glob, using find. Use for filename discovery, locating config/docs/tests, or narrowing a work area before reading. Skips .git and node_modules unless the path points into them. Scoped paths are canonicalized through the workspace jail. Read-only and safe to retry.",
    inputSchema: findInputSchema,
    toModelOutput: ({ output }) => toTextModelOutput(output),
    execute: (input) => executeSandboxFind(input, sandboxOptions),
  });
}

export const createDaytonaFindTool = createSandboxFindTool;
