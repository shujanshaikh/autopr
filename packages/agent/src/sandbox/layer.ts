import { Layer } from "effect";

import { ComputerUse } from "./computer-use";
import { Sandboxes } from "./sandboxes";

/**
 * Every sandbox service: `Sandboxes` with its Daytona, E2B, and Sandbox SDK
 * providers, and desktop readiness. Reads provider settings from `Config`.
 */
export const SandboxLayer = Layer.mergeAll(Sandboxes.layer, ComputerUse.layer);
