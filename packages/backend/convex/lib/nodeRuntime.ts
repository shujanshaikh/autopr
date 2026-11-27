"use node";

import { ComputerUse, DaytonaClient, E2BSandboxes, SandboxLayer, Sandboxes } from "@autopr/agent/sandbox";
import { Layer, ManagedRuntime } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";

import { type ActionRunner, makeActionRunner } from "./action";
import { E2BLifecycleEvents } from "./e2bUsage";
import { R2Storage } from "./r2";
import { RecordingUploads } from "./recordingUploads";
import { DaytonaAnalytics, SandboxCostSync } from "./sandboxCostSync";
import { E2BSecrets, SandboxEnvironmentUpdates } from "./sandboxEnvironmentUpdates";
import { SandboxPreviews } from "./sandboxPreviews";
import { ThreadWorkspaces } from "./threadWorkspaces";

/** Provider clients: sandboxes, secrets, R2, and usage APIs. */
const ProviderLayer = Layer.mergeAll(
  SandboxLayer,
  DaytonaClient.layer,
  E2BSecrets.layer,
  E2BLifecycleEvents.layer,
  DaytonaAnalytics.layer,
  R2Storage.layer,
).pipe(Layer.provideMerge(FetchHttpClient.layer));

/** Every service `"use node"` actions run with. Provider settings come from `Config`. */
const NodeActionLayer = Layer.mergeAll(
  ThreadWorkspaces.layer,
  SandboxPreviews.layer,
  SandboxEnvironmentUpdates.layer,
  RecordingUploads.layer,
  SandboxCostSync.layer,
).pipe(Layer.provideMerge(ProviderLayer));

/** What `"use node"` action programs can use. Listed because Convex's API types include this module. */
export type NodeActionServices =
  | ThreadWorkspaces
  | SandboxPreviews
  | SandboxEnvironmentUpdates
  | RecordingUploads
  | SandboxCostSync
  | Sandboxes
  | E2BSandboxes
  | ComputerUse
  | DaytonaClient
  | E2BSecrets
  | E2BLifecycleEvents
  | DaytonaAnalytics
  | R2Storage
  | HttpClient.HttpClient;

const runtime = ManagedRuntime.make(NodeActionLayer);

/** Runs a `"use node"` action's program; see `makeActionRunner`. */
export const runNodeAction: ActionRunner<NodeActionServices> = makeActionRunner(runtime);
