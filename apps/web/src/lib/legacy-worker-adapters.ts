/**
 * @deprecated Promise adapters over the model credential services for the
 * Trigger.dev tasks and `agent-turn`, which move to Effect in #56 and build
 * their worker runtime from `ModelCredentialsLayer`; that PR deletes this module.
 */
import { ManagedRuntime } from "effect";

import {
  createAgentResponsesModel as createAgentResponsesModelEffect,
  revokeAgentModelGrant as revokeAgentModelGrantEffect,
} from "#/lib/agent-auth-runtime-server";
import { appMemoMap, ModelCredentialsLayer } from "#/lib/runtime-layers";
import type { AgentModelOptions } from "#/lib/trigger-agent-contract";

const runtime = ManagedRuntime.make(ModelCredentialsLayer, { memoMap: appMemoMap });

/** @deprecated Use `createAgentResponsesModel` from `agent-auth-runtime-server`. */
export const createAgentResponsesModel = (options: AgentModelOptions) =>
  runtime.runPromise(createAgentResponsesModelEffect(options));

/** @deprecated Use `revokeAgentModelGrant` from `agent-auth-runtime-server`. */
export const revokeAgentModelGrant = (options: AgentModelOptions) =>
  runtime.runPromise(revokeAgentModelGrantEffect(options));
