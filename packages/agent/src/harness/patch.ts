import { applyFileDiff, createdFileContent, PatchError, type PatchOperation } from "@autopr/shared/patch";
import { SandboxError as SdkError } from "@opencoredev/sandbox-sdk";

import { shellQuote } from "../sandbox/shell";
import type { SandboxSession } from "../sandbox/handle";

export const PATCH_TOOL = "apply_patch";

export interface PatchResult {
  readonly status: "completed" | "failed";
  readonly output: string;
}

const COMMAND_TIMEOUT_MS = 30_000;

export function sandboxPath(workDir: string, path: string) {
  const segments: string[] = [];
  for (const segment of (path.startsWith("/") ? path : `${workDir}/${path}`).split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

const directoryOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

async function readText(session: SandboxSession, path: string) {
  if (session.sandbox.device) {
    return await session.sdk.files.read(path, { as: "bytes" }).then((data) => new TextDecoder().decode(data), (error: unknown) => {
      if (error instanceof SdkError && error.code === "file_not_found") return undefined;
      throw error;
    });
  }
  const exists = await session.sdk.run(`test -f ${shellQuote(path)}`, { cwd: "/", timeoutMs: COMMAND_TIMEOUT_MS });
  if (exists.exitCode !== 0) return undefined;
  return new TextDecoder().decode(await session.sdk.files.read(path, { as: "bytes" }));
}

async function writeText(session: SandboxSession, path: string, content: string) {
  if (!session.sandbox.device) {
    await session.sdk.run(`mkdir -p -- ${shellQuote(directoryOf(path))}`, { cwd: "/", timeoutMs: COMMAND_TIMEOUT_MS });
  }
  await session.sdk.files.write(path, new TextEncoder().encode(content));
}

export async function applyPatchOperation(session: SandboxSession, operation: PatchOperation): Promise<PatchResult> {
  const path = sandboxPath(session.workDir, operation.path);
  try {
    if (operation.type === "create_file") {
      await writeText(session, path, createdFileContent(operation.diff));
      return { status: "completed", output: `Created ${operation.path}.` };
    }
    const current = await readText(session, path);
    if (current === undefined) return { status: "failed", output: `No file exists at ${operation.path}.` };
    if (operation.type === "delete_file") {
      const removed = await session.sdk.run(`rm -f -- ${shellQuote(path)}`, { cwd: "/", timeoutMs: COMMAND_TIMEOUT_MS });
      return removed.exitCode === 0
        ? { status: "completed", output: `Deleted ${operation.path}.` }
        : { status: "failed", output: `Could not delete ${operation.path}.` };
    }
    await writeText(session, path, applyFileDiff(current, operation.diff));
    return { status: "completed", output: `Updated ${operation.path}.` };
  } catch (error) {
    if (error instanceof PatchError) {
      return { status: "failed", output: `${error.message}\nNothing was changed. Read ${operation.path} again and send a diff whose context and removed lines match it exactly.` };
    }
    return { status: "failed", output: error instanceof Error ? error.message : String(error) };
  }
}
