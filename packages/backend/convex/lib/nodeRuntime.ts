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

const ProviderLayer = Layer.mergeAll(
  SandboxLayer,
  DaytonaClient.layer,
  E2BSecrets.layer,
  E2BLifecycleEvents.layer,
  DaytonaAnalytics.layer,
  R2Storage.layer,
).pipe(Layer.provideMerge(FetchHttpClient.layer));

const NodeActionLayer = Layer.mergeAll(
  ThreadWorkspaces.layer,
  SandboxPreviews.layer,
  SandboxEnvironmentUpdates.layer,
  RecordingUploads.layer,
  SandboxCostSync.layer,
).pipe(Layer.provideMerge(ProviderLayer));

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

export const runNodeAction: ActionRunner<NodeActionServices> = makeActionRunner(runtime);
