import "@tanstack/react-start/server-only";

import { SandboxLayer } from "@autopr/agent/sandbox";
import { Layer, ManagedRuntime } from "effect";

import { ConvexServer } from "#/lib/convex-server";
import { DockRelayLayer } from "#/lib/dock-relay-server";
import { GithubApi } from "#/lib/github-api";
import { GithubAppUserOAuth } from "#/lib/github-app-user-server";
import { GithubAccount, GithubApp } from "#/lib/github-oauth-server";
import { appMemoMap, ServiceClientsLayer } from "#/lib/runtime-layers";
import { TriggerRuns } from "#/lib/trigger-agent-run-server";
import { WorkOSSession } from "#/lib/workos-session";

export const ServerLayer = Layer.mergeAll(
  SandboxLayer,
  ConvexServer.layer,
  GithubAccount.layer.pipe(Layer.provideMerge(GithubAppUserOAuth.layer)),
  GithubApp.layer,
  GithubApi.layer,
  TriggerRuns.layer,
  DockRelayLayer,
).pipe(
  Layer.provideMerge(WorkOSSession.layer),
  Layer.provideMerge(ServiceClientsLayer),
);

export const ServerRuntime = ManagedRuntime.make(ServerLayer, { memoMap: appMemoMap });

export type ServerServices = Layer.Success<typeof ServerLayer>;
