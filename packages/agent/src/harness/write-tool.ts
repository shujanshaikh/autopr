import { Effect, Schema } from "effect";

import type { SandboxSession } from "../sandbox/handle";
import { sdkCall } from "../sandbox/sdk-attach";
import { toolInput } from "../tool";
import type { FileLocks } from "./file-locks";
import { machinePath } from "./guest";
import type { MachineTool } from "./machine-tool";

const WriteInput = Schema.Struct({
  path: Schema.String.annotate({ description: "Path of the file, relative to the repository or absolute" }),
  content: Schema.String.annotate({ description: "The whole content of the file" }),
});

export const writeTool = (session: SandboxSession, locked: FileLocks): MachineTool<typeof WriteInput.Type> => ({
  name: "write",
  description: "Create a file or replace all of it, creating missing folders. Use edit to change part of a file.",
  inputSchema: toolInput(WriteInput),
  call: Effect.fnUntraced(function* ({ path: requested, content }) {
    const path = machinePath(session, requested);
    yield* locked(path, sdkCall(session.sandbox.id, () => session.sdk.files.write(path, content)));
    return `Wrote ${Buffer.byteLength(content)} bytes to ${requested}.`;
  }),
});
