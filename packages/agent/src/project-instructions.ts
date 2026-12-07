import { PILOT_CREW_RULES_FILE, PILOT_RULES_FILE } from "@autopr/shared/pilot";
import { DRIVE_INSTRUCTIONS_FILE, driveSandboxDir } from "@autopr/shared/drive";
import { Effect, Schema } from "effect";

import { type DriveMount, mountScopes } from "./drive";
import type { SandboxSession } from "./sandbox/handle";
import { sdkCall } from "./sandbox/sdk-attach";
import { shellQuote } from "./sandbox/shell";

const MAX_INSTRUCTION_BYTES = 32 * 1024;
const MISSING_FILE = "-";
const UNREADABLE_FILE = "!";

export class ProjectInstructionsError extends Schema.TaggedError<ProjectInstructionsError>()(
  "ProjectInstructionsError",
  { path: Schema.String, message: Schema.String },
) {}

export interface ProjectInstruction {
  readonly path: string;
  readonly content: string;
}

type InstructionFile =
  | { readonly status: "missing" }
  | { readonly status: "unreadable" }
  | { readonly status: "read"; readonly content: Buffer; readonly totalBytes: number };

const readInstructionFiles = Effect.fnUntraced(function* (session: SandboxSession, paths: ReadonlyArray<string>) {
  const script = paths.map((path) => {
    const quoted = shellQuote(path);
    return [
      `if [ ! -e ${quoted} ]; then printf '%s\\n\\n' '${MISSING_FILE}'`,
      `elif [ -f ${quoted} ] && size=$(wc -c < ${quoted}) && data=$(head -c ${MAX_INSTRUCTION_BYTES} -- ${quoted} | base64 | tr -d '\\n'); then printf '%s\\n%s\\n' "$size" "$data"`,
      `else printf '%s\\n\\n' '${UNREADABLE_FILE}'; fi`,
    ].join("; ");
  });
  const result = yield* sdkCall(session.sandbox.id, () => session.sdk.run(
    ["set -o pipefail", ...script].join("\n"),
    { cwd: "/", timeoutMs: 30_000, maxOutputBytes: 16 * 1024 * 1024 },
  ));
  if (result.timedOut || result.exitCode !== 0) {
    return yield* new ProjectInstructionsError({
      path: paths.join(", "),
      message: `Could not read ${paths.join(" or ")}: ${result.stderr || result.output || "unknown error"}`,
    });
  }

  const lines = result.stdout.split("\n");
  return paths.map((_, index): InstructionFile => {
    const size = lines[index * 2]?.trim();
    if (size === MISSING_FILE) return { status: "missing" };
    const totalBytes = Number.parseInt(size ?? "", 10);
    if (!Number.isFinite(totalBytes)) return { status: "unreadable" };
    return { status: "read", content: Buffer.from(lines[index * 2 + 1] ?? "", "base64"), totalBytes };
  });
});

function instructionContent(file: InstructionFile | undefined) {
  const content = file?.status === "read" ? file.content.toString("utf8").trim() : undefined;
  if (file?.status !== "read" || !content) return undefined;
  return file.totalBytes > MAX_INSTRUCTION_BYTES
    ? `${content}\n\n[Instruction file truncated by harness byte limit.]`
    : content;
}

export const loadDriveInstructions = Effect.fn("loadDriveInstructions")(function* (
  session: SandboxSession,
  mount: Pick<DriveMount, "root" | "pilotRole">,
) {
  const directory = session.workDir.replace(/\/+$/, "");
  const pilotFile = mount.pilotRole === "crew" ? PILOT_CREW_RULES_FILE : PILOT_RULES_FILE;
  const relativePaths = mountScopes(mount).map((scope) =>
    `${driveSandboxDir(mount.root, scope)}/${scope === "pilot" ? pilotFile : DRIVE_INSTRUCTIONS_FILE}`);
  const files = yield* readInstructionFiles(session, relativePaths.map((path) => `${directory}/${path}`));
  return relativePaths.flatMap((path, index): ProjectInstruction[] => {
    const content = instructionContent(files[index]);
    return content ? [{ path, content }] : [];
  });
});

const INSTRUCTION_FILENAMES = ["AGENTS.md", "CLAUDE.md"];

export const loadProjectInstructions = Effect.fn("loadProjectInstructions")(function* (session: SandboxSession) {
  const directory = session.workDir.replace(/\/+$/, "");
  const files = yield* readInstructionFiles(session, INSTRUCTION_FILENAMES.map((filename) => `${directory}/${filename}`));
  return INSTRUCTION_FILENAMES.flatMap((path, index): ProjectInstruction[] => {
    const content = instructionContent(files[index]);
    return content ? [{ path, content }] : [];
  }).slice(0, 1);
});
