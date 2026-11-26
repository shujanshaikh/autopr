import type { SandboxContext } from "./sandbox";
import { shellQuote } from "./sandbox/shell";
import type { ProjectInstructionFile } from "./system-prompt";

const INSTRUCTION_FILENAMES = ["AGENTS.override.md", "AGENTS.md"];
const MAX_INSTRUCTION_BYTES = 32 * 1024;
const MISSING_FILE_EXIT_CODE = 43;

/**
 * Reads the first non-empty instruction file in the working directory. A
 * missing file is skipped; any other failure throws rather than silently
 * dropping the repository's instructions.
 */
export async function loadProjectInstructions(context: SandboxContext): Promise<ProjectInstructionFile[]> {
  const directory = context.workDir.replace(/\/+$/, "");
  for (const filename of INSTRUCTION_FILENAMES) {
    const file = await readFilePrefix(context, `${directory}/${filename}`, MAX_INSTRUCTION_BYTES);
    const content = file?.content.toString("utf8").trim();
    if (!file || !content) continue;

    return [{
      path: filename,
      content: file.totalBytes > MAX_INSTRUCTION_BYTES
        ? `${content}\n\n[Instruction file truncated by harness byte limit.]`
        : content,
    }];
  }

  return [];
}

/**
 * `head -c` caps the bytes on the sandbox host, so an oversized file is never
 * transferred or buffered whole. Returns undefined when the file is missing.
 */
async function readFilePrefix(context: SandboxContext, path: string, maxBytes: number) {
  const quoted = shellQuote(path);
  const result = await context.sandbox.run(
    `if [ ! -e ${quoted} ]; then exit ${MISSING_FILE_EXIT_CODE}; fi; wc -c < ${quoted}; head -c ${maxBytes} -- ${quoted} | base64 | tr -d '\\n'`,
    { cwd: "/", timeoutMs: 30_000, maxOutputBytes: 16 * 1024 * 1024 },
  );
  if (result.exitCode === MISSING_FILE_EXIT_CODE) return undefined;
  if (result.timedOut || result.exitCode !== 0) {
    throw new Error(`Could not read ${path}: ${result.stderr || result.output || "unknown error"}`);
  }

  const separator = result.stdout.indexOf("\n");
  const totalBytes = Number.parseInt(separator === -1 ? result.stdout : result.stdout.slice(0, separator), 10);
  if (!Number.isFinite(totalBytes)) {
    throw new Error(`Could not read the size of ${path}.`);
  }
  const payload = separator === -1 ? "" : result.stdout.slice(separator + 1);
  return { content: Buffer.from(payload, "base64"), totalBytes };
}
