import { Layer } from "effect";

import { BoatApi } from "./boat";
import { Sandboxes } from "./sandboxes";

export const SandboxLayer = Sandboxes.layerNoDeps.pipe(Layer.provideMerge(BoatApi.layer));
