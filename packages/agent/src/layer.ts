import { Layer } from "effect";

import { SandboxLayer } from "./sandbox/layer";
import { CuaGateway } from "./tools/cua-client";
import { FileWriteLocks } from "./tools";

/**
 * Everything `makeSandboxTools` and `makeAgentRun` need. Build it once per
 * process, in the entrypoint's runtime, so sandbox connections and file
 * locks are shared by every turn.
 */
export const AgentLayer = Layer.mergeAll(CuaGateway.layer, FileWriteLocks.layer).pipe(
  Layer.provideMerge(SandboxLayer),
);
