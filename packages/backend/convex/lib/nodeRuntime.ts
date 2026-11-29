"use node";

import { SandboxLayer, type Sandboxes } from "@autopr/agent/sandbox";
import { Layer, ManagedRuntime } from "effect";

import { type ActionRunner, makeActionRunner } from "./action";
import { R2Storage } from "./r2";
import { RecordingUploads } from "./recordingUploads";
import { SandboxCostSync } from "./sandboxCostSync";
import { SandboxEnvironmentUpdates } from "./sandboxEnvironmentUpdates";
import { SandboxPreviews } from "./sandboxPreviews";
import { ThreadWorkspaces } from "./threadWorkspaces";

const ProviderLayer = Layer.mergeAll(SandboxLayer, R2Storage.layer);

const NodeActionLayer = ThreadWorkspaces.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(
    SandboxPreviews.layer,
    SandboxEnvironmentUpdates.layer,
    RecordingUploads.layer,
    SandboxCostSync.layer,
  )),
  Layer.provideMerge(ProviderLayer),
);

export type NodeActionServices =
  | ThreadWorkspaces
  | SandboxPreviews
  | SandboxEnvironmentUpdates
  | RecordingUploads
  | SandboxCostSync
  | Sandboxes
  | R2Storage;

const runtime = ManagedRuntime.make(NodeActionLayer);

export const runNodeAction: ActionRunner<NodeActionServices> = makeActionRunner(runtime);
