import { applyFileDiff, createdFileContent, PatchError, simplePatchSections, type PatchOperation } from "@autopr/shared/patch";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import { Effect } from "effect";

import type { SandboxSession } from "../sandbox/handle";
import { sdkCall } from "../sandbox/sdk-attach";
import { machinePath, runGuestScript } from "./guest";
import { ToolFailed } from "./machine-tool";

export const PATCH_TOOL = "apply_patch";

export interface PatchResult {
  readonly status: "completed" | "failed";
  readonly output: string;
}

const EXACT_PATCH = String.raw`const original = new TextDecoder().decode(fs.readFileSync(input.path));
const fallback = () => { say({}, "fallback"); process.exit(0); };
if (original.includes("\r") || !original.endsWith("\n")) fallback();
const lines = original.slice(0, -1).split("\n");
let cursor = 0;
for (const { before, after } of input.sections) {
  const last = lines.length - before.length;
  while (cursor <= last && !before.every((line, i) => lines[cursor + i] === line)) cursor++;
  if (cursor > last) fallback();
  lines.splice(cursor, before.length, ...after);
  cursor += after.length;
}
fs.writeFileSync(input.path, lines.length ? lines.join("\n") + "\n" : "");
say({}, "updated");
`;

const patched = <A>(operation: PatchOperation, content: () => A) => Effect.try({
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
  const stat = yield* onMachine(() => files.stat(path).catch((error: unknown) => {
    if (error instanceof SandboxError && error.code === "file_not_found") return undefined;
    throw error;
  }));
  if (!stat) return yield* new ToolFailed({ message: `No file exists at ${operation.path}.` });
  if (operation.type === "delete_file") {
    yield* onMachine(() => files.remove(path));
    return `Deleted ${operation.path}.`;
  }
  if (stat.type === "file" && stat.size > 4096 && session.sdk.provider && session.sdk.provider !== "memory" &&
    Buffer.byteLength(operation.diff) < Math.min(stat.size / 2, 32_000)) {
    const sections = yield* patched(operation, () => simplePatchSections(operation.diff));
    if (sections?.length) {
      const { body } = yield* runGuestScript(session, EXACT_PATCH, { path, sections }, { header: "{}", body: "fallback" });
      if (body === "updated") return `Updated ${operation.path}.`;
      if (body !== "fallback") return yield* new ToolFailed({ message: "Unexpected patch response." });
    }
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
