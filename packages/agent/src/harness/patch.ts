import { applyFileDiff, createdFileContent, PatchError, type PatchOperation } from "@autopr/shared/patch";

import type { SandboxSession } from "../sandbox/handle";

export const PATCH_TOOL = "apply_patch";

export interface PatchResult {
  readonly status: "completed" | "failed";
  readonly output: string;
}

function resolvePath(workDir: string, path: string) {
  const segments: string[] = [];
  for (const segment of (path.startsWith("/") ? path : `${workDir}/${path}`).split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

const writeText = (session: SandboxSession, path: string, content: string) =>
  session.sdk.files.write(path, new TextEncoder().encode(content));

export async function applyPatchOperation(session: SandboxSession, operation: PatchOperation): Promise<PatchResult> {
  const path = resolvePath(session.workDir, operation.path);
  try {
    if (operation.type === "create_file") {
      await writeText(session, path, createdFileContent(operation.diff));
      return { status: "completed", output: `Created ${operation.path}.` };
    }
    if (!(await session.sdk.files.exists(path))) return { status: "failed", output: `No file exists at ${operation.path}.` };
    if (operation.type === "delete_file") {
      await session.sdk.files.remove(path);
      return { status: "completed", output: `Deleted ${operation.path}.` };
    }
    const current = new TextDecoder().decode(await session.sdk.files.read(path, { as: "bytes" }));
    await writeText(session, path, applyFileDiff(current, operation.diff));
    return { status: "completed", output: `Updated ${operation.path}.` };
  } catch (error) {
    if (error instanceof PatchError) {
      return { status: "failed", output: `${error.message}\nNothing was changed. Read ${operation.path} again and send a diff whose context and removed lines match it exactly.` };
    }
    return { status: "failed", output: error instanceof Error ? error.message : String(error) };
  }
}
