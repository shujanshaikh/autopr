import { Effect, Schema } from "effect";

import type { SandboxSession } from "./sandbox/handle";
import { sdkCall } from "./sandbox/sdk-attach";
import { shellQuote } from "./sandbox/shell";
import type { ProjectInstructionFile } from "./system-prompt";

const INSTRUCTION_FILENAMES = ["AGENTS.override.md", "AGENTS.md"];
const MAX_INSTRUCTION_BYTES = 32 * 1024;
const MISSING_FILE = "-";

export class ProjectInstructionsError extends Schema.TaggedError<ProjectInstructionsError>()(
  "ProjectInstructionsError",
  { path: Schema.String, message: Schema.String },
) {}

const readInstructionFiles = Effect.fnUntraced(function* (session: SandboxSession, paths: ReadonlyArray<string>) {
  const script = paths.map((path) => {
    const quoted = shellQuote(path);
    return `if [ -e ${quoted} ]; then wc -c < ${quoted} || exit 1; head -c ${MAX_INSTRUCTION_BYTES} -- ${quoted} | base64 | tr -d '\\n' || exit 1; echo; else echo ${MISSING_FILE}; echo; fi`;
  });
  const result = yield* sdkCall(session.provider, session.sandbox.id, () => session.sdk.run(
    ["set -o pipefail", ...script].join("\n"),
    { cwd: "/", timeoutMs: 30_000, maxOutputBytes: 16 * 1024 * 1024 },
  ));
  const failure = (message: string) => new ProjectInstructionsError({ path: paths.join(", "), message });
  if (result.timedOut || result.exitCode !== 0) {
    return yield* failure(`Could not read ${paths.join(" or ")}: ${result.stderr || result.output || "unknown error"}`);
  }

  const lines = result.stdout.split("\n");
  const files: Array<{ content: Buffer; totalBytes: number } | undefined> = [];
  for (const [index, path] of paths.entries()) {
    const size = lines[index * 2]?.trim();
    if (size === MISSING_FILE) {
      files.push(undefined);
      continue;
    }
    const totalBytes = Number.parseInt(size ?? "", 10);
    if (!Number.isFinite(totalBytes)) return yield* failure(`Could not read the size of ${path}.`);
    files.push({ content: Buffer.from(lines[index * 2 + 1] ?? "", "base64"), totalBytes });
  }
  return files;
});

export const loadProjectInstructions = Effect.fn("loadProjectInstructions")(function* (session: SandboxSession) {
  const directory = session.workDir.replace(/\/+$/, "");
  const files = yield* readInstructionFiles(session, INSTRUCTION_FILENAMES.map((filename) => `${directory}/${filename}`));
  for (const [index, filename] of INSTRUCTION_FILENAMES.entries()) {
    const file = files[index];
    const content = file?.content.toString("utf8").trim();
    if (!file || !content) continue;

    return [{
      path: filename,
      content: file.totalBytes > MAX_INSTRUCTION_BYTES
        ? `${content}\n\n[Instruction file truncated by harness byte limit.]`
        : content,
    }] satisfies ProjectInstructionFile[];
  }
  return [] satisfies ProjectInstructionFile[];
});
