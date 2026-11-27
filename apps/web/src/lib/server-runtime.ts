import "@tanstack/react-start/server-only";

import { SandboxLayer } from "@autopr/agent/sandbox";
import { Layer, ManagedRuntime } from "effect";

import { ConvexServer } from "#/lib/convex-server";
import { GithubApi } from "#/lib/github-api";
import { GithubAccount, GithubApp } from "#/lib/github-oauth-server";
import { appMemoMap, ModelCredentialsLayer } from "#/lib/runtime-layers";
import { TriggerRuns } from "#/lib/trigger-agent-run-server";
import { WorkOSSession } from "#/lib/workos-session";

/** Every service API routes use: the signed-in session, Convex, GitHub, sandboxes, Trigger.dev runs, and model credentials. */
export const ServerLayer = Layer.mergeAll(
  SandboxLayer,
  ConvexServer.layer,
  GithubAccount.layer,
  GithubApp.layer,
  GithubApi.layer,
  TriggerRuns.layer,
).pipe(
  Layer.provideMerge(WorkOSSession.layer),
  Layer.provideMerge(ModelCredentialsLayer),
);

/** The web server's one runtime. Route handlers run their programs on it through `runRoute`. */
export const ServerRuntime = ManagedRuntime.make(ServerLayer, { memoMap: appMemoMap });

export type ServerServices = Layer.Success<typeof ServerLayer>;
