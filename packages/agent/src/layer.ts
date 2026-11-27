import { Layer } from "effect";

import { SandboxLayer } from "./sandbox/layer";
import { CuaGateway } from "./tools/cua-client";
import { FileWriteLocks } from "./tools";

export const AgentLayer = Layer.mergeAll(CuaGateway.layer, FileWriteLocks.layer).pipe(
  Layer.provideMerge(SandboxLayer),
);
