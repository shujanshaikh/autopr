import { Layer } from "effect";

import { SandboxLayer } from "./sandbox/layer";
import { FileWriteLocks } from "./tools";

export const AgentLayer = FileWriteLocks.layer.pipe(Layer.provideMerge(SandboxLayer));
