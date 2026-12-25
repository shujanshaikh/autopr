import { createHash } from "node:crypto";

import { applyFileDiff, createdFileContent, PatchError, simplePatchSections, type PatchOperation } from "@autopr/shared/patch";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import { Effect, Schema } from "effect";

import type { SandboxSession } from "../sandbox/handle";
import { sdkCall } from "../sandbox/sdk-attach";
import { fitsInline, machinePath, runGuestScript } from "./guest";
import { ToolFailed } from "./machine-tool";

export interface PatchResult {
  readonly status: "completed" | "failed";
  readonly output: string;
}

const EXACT_PATCH = String.raw`let bytes;
try { bytes = fs.readFileSync(input.path); } catch (error) {
  say({ status: error.code === "ENOENT" ? "missing" : "fallback" });
  process.exit(0);
}
const fallback = () => {
  if (bytes.length > 49152) say({ status: "fallback" });
  else say({ status: "fallback", sha256: require("crypto").createHash("sha256").update(bytes).digest("hex") }, bytes.toString("base64"));
  process.exit(0);
};
let original;
try { original = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { fallback(); }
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
try { fs.writeFileSync(input.path, lines.length ? lines.join("\n") + "\n" : ""); } catch (error) {
  if (["EACCES", "EPERM", "EROFS"].includes(error.code)) fallback();
  throw error;
}
say({ status: "updated" });
`;

const decodeHeader = Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({
  status: Schema.Literals(["updated", "missing", "fallback"]),
  sha256: Schema.optional(Schema.String),
})));

const returnedFile = (body: string, sha256: string | undefined) => {
  const bytes = Buffer.from(body, "base64");
  return createHash("sha256").update(bytes).digest("hex") === sha256 ? bytes : undefined;
};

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
  const missing = new ToolFailed({ message: `No file exists at ${operation.path}.` });
  const onExisting = <A>(call: () => PromiseLike<A>) => onMachine(call).pipe(Effect.catchIf(
    ({ reason }) => "cause" in reason && reason.cause instanceof SandboxError && reason.cause.code === "file_not_found",
    () => missing,
  ));
  if (operation.type === "delete_file") {
    yield* onExisting(() => files.remove(path));
    return `Deleted ${operation.path}.`;
  }
  let returned: Uint8Array | undefined;
  if (session.sdk.provider && session.sdk.provider !== "memory") {
    const sections = yield* patched(operation, () => simplePatchSections(operation.diff));
    if (sections?.length && fitsInline({ path, sections })) {
      const { header, body } = yield* runGuestScript(session, EXACT_PATCH, { path, sections }, { header: '{"status":"fallback"}', body: "" });
      const { status, sha256 } = yield* decodeHeader(header).pipe(Effect.mapError(() => new ToolFailed({ message: "Unexpected patch response." })));
      if (status === "updated") return `Updated ${operation.path}.`;
      if (status === "missing") return yield* missing;
      returned = returnedFile(body, sha256);
    }
  }
  const bytes = returned ?? (yield* onExisting(() => files.read(path, { as: "bytes" })));
  const current = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => new ToolFailed({ message: `${operation.path} is not UTF-8 text. Nothing was changed. Use bash to change it.` }),
  });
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
