"use node";

import { SandboxLayer, type Sandboxes } from "@autopr/agent/sandbox";
import { Effect, Layer, ManagedRuntime } from "effect";
import { FetchHttpClient } from "effect/http";

import { type ActionRunner, makeActionRunner } from "./action";
import { asBoatOwner } from "./boatCredentials";
import { BoatOAuth } from "./boatOAuth";
import { currentIdentity } from "./functions";
import { SandboxEnvironmentUpdates } from "./sandboxEnvironmentUpdates";
import { SandboxPreviews } from "./sandboxPreviews";
import { ThreadWorkspaces } from "./threadWorkspaces";

const ProviderLayer = Layer.mergeAll(SandboxLayer, BoatOAuth.layer.pipe(Layer.provide(FetchHttpClient.layer)));

const NodeActionLayer = ThreadWorkspaces.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(
    SandboxPreviews.layer,
    SandboxEnvironmentUpdates.layer,
  )),
  Layer.provideMerge(ProviderLayer),
);

export type NodeActionServices =
  | ThreadWorkspaces
  | SandboxPreviews
  | SandboxEnvironmentUpdates
  | Sandboxes
  | BoatOAuth;

const runtime = ManagedRuntime.make(NodeActionLayer);

const runAction = makeActionRunner(runtime);

export const runNodeAction: ActionRunner<NodeActionServices> = (ctx, program) =>
  runAction(ctx, Effect.flatMap(currentIdentity, (identity) => program.pipe(asBoatOwner(identity?.subject))));
