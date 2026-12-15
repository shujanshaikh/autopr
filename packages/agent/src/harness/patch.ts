import { applyFileDiff, createdFileContent, PatchError, type PatchOperation } from "@autopr/shared/patch";
import { Effect } from "effect";

import type { SandboxSession } from "../sandbox/handle";
import { sdkCall } from "../sandbox/sdk-attach";
import { machinePath } from "./guest";
import { ToolFailed } from "./machine-tool";

export const PATCH_TOOL = "apply_patch";

export interface PatchResult {
  readonly status: "completed" | "failed";
  readonly output: string;
}

const patched = (operation: PatchOperation, content: () => string) => Effect.try({
  try: content,
  catch: (error) => new ToolFailed({
    message: error instanceof PatchError
      ? `${error.message}\nNothing was changed. Read ${operation.path} again and send a diff whose context and removed lines match it exactly.`
      : String(error),
  }),
});

const applyOperation = Effect.fnUntraced(function* (session: SandboxSession, operation: PatchOperation) {
  const { files } = session.sdk;
  const path = machinePath(session, operation.path);
  const onMachine = <A>(call: () => PromiseLike<A>) => sdkCall(session.sandbox.id, call);
  const writeText = (text: string) => onMachine(() => files.write(path, new TextEncoder().encode(text)));
  if (operation.type === "create_file") {
    yield* writeText(yield* patched(operation, () => createdFileContent(operation.diff)));
    return `Created ${operation.path}.`;
  }
  if (!(yield* onMachine(() => files.exists(path)))) return yield* new ToolFailed({ message: `No file exists at ${operation.path}.` });
  if (operation.type === "delete_file") {
    yield* onMachine(() => files.remove(path));
    return `Deleted ${operation.path}.`;
  }
  const current = new TextDecoder().decode(yield* onMachine(() => files.read(path, { as: "bytes" })));
  yield* writeText(yield* patched(operation, () => applyFileDiff(current, operation.diff)));
  return `Updated ${operation.path}.`;
});

export const applyPatchOperation = (session: SandboxSession, operation: PatchOperation): Effect.Effect<PatchResult> =>
  applyOperation(session, operation).pipe(
    Effect.match({
      onSuccess: (output): PatchResult => ({ status: "completed", output }),
      onFailure: ({ message }): PatchResult => ({ status: "failed", output: message }),
    }),
    Effect.withSpan("MachineTool.apply_patch"),
  );
