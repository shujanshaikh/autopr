import { Layer } from "effect";

import { ComputerUse } from "./computer-use";
import { Sandboxes } from "./sandboxes";

export const SandboxLayer = Layer.mergeAll(Sandboxes.layer, ComputerUse.layer);
