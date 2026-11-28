"use node";

import {
  type SandboxError,
  runSandboxCommand,
  sandboxDefaultWorkDir,
  Sandboxes,
  type SandboxSession,
} from "@autopr/agent/sandbox";
import { isNativeSandboxProvider, sandboxProviderLabel, type SandboxProvider } from "@autopr/config/sandbox-providers";
import { Clock, Effect, Schema } from "effect";

import { internal } from "../_generated/api";
import { type ActionContext, runAfter, runMutation } from "./action";
import { ClientError, type ConvexFailure } from "./errors";
import { sandboxCommandText } from "./sandboxCommandOutput";

export type ProjectSandbox = { sandboxId: string; sandboxProvider: SandboxProvider };

const GIT_COMMAND_TIMEOUT_SECONDS = 120;

export class SandboxCommandFailed extends Schema.TaggedError<SandboxCommandFailed>()("SandboxCommandFailed", {
  message: Schema.String,
  exitCode: Schema.Number,
}) {}

export const syncE2BUsage = (
  project: ProjectSandbox,
  running: boolean,
): Effect.Effect<void, ConvexFailure, ActionContext> =>
  project.sandboxProvider === "e2b"
    ? runMutation(internal.sandboxCosts.requestE2BUsageSyncInternal, { sandboxId: project.sandboxId, running })
      .pipe(Effect.asVoid)
    : Effect.void;

export const connectProjectSandbox = Effect.fnUntraced(function* (
  project: ProjectSandbox,
): Effect.fn.Return<SandboxSession, SandboxError | ConvexFailure, Sandboxes | ActionContext> {
  const { sandbox, sdk } = yield* Sandboxes.use((sandboxes) =>
    sandboxes.connect({ provider: project.sandboxProvider, sandboxId: project.sandboxId }));
  yield* syncE2BUsage(project, true);
  return {
    provider: project.sandboxProvider,
    sandbox,
    sdk,
    workDir: sandboxDefaultWorkDir(project.sandboxProvider),
  } satisfies SandboxSession;
});

export const withBaseMachine = <A, E, R>(
  key: { authorId: string; projectId: string },
  use: Effect.Effect<A, E, R>,
) => Effect.scoped(Effect.gen(function* () {
  const args = { authorId: key.authorId, projectId: key.projectId, leaseId: crypto.randomUUID() };
  yield* Effect.acquireRelease(
    runMutation(internal.projects.reserveBaseMachineInternal, args),
    () => runMutation(internal.projects.releaseBaseMachineInternal, args).pipe(
      Effect.catch((error) => Effect.logWarning("Could not release the project machine reservation", error)),
    ),
  );
  return yield* use;
}));

export const runGit = Effect.fnUntraced(function* (
  session: SandboxSession,
  command: string,
  options: { allowFailure?: boolean } = {},
) {
  const result = yield* runSandboxCommand(session, command, { timeoutSeconds: GIT_COMMAND_TIMEOUT_SECONDS });
  if (!options.allowFailure && result.exitCode !== undefined && result.exitCode !== 0) {
    return yield* new SandboxCommandFailed({
      message: sandboxCommandText(result) || "Sandbox Git command failed.",
      exitCode: result.exitCode,
    });
  }
  return result;
});

export const requireNativeProvider = (provider: SandboxProvider, feature: string) =>
  isNativeSandboxProvider(provider)
    ? Effect.void
    : Effect.fail(new ClientError({
        code: "SANDBOX_FEATURE_UNAVAILABLE",
        message: `${sandboxProviderLabel(provider)} sandboxes do not support ${feature}.`,
      }));

export const deleteThreadMachine = Effect.fnUntraced(function* (machine: {
  authorId: string;
  projectId: string;
  sandboxId: string;
  sandboxProvider: SandboxProvider;
  repoFullName?: string;
}, { alreadyDeleting = false } = {}): Effect.fn.Return<void, SandboxError | ConvexFailure, Sandboxes | ActionContext> {
  yield* runMutation(internal.sandboxCosts.markPendingFinalizationInternal, {
    authorId: machine.authorId,
    projectId: machine.projectId,
    sandboxId: machine.sandboxId,
    repoFullName: machine.repoFullName,
    sandboxProvider: machine.sandboxProvider,
    sandboxCreatedAt: yield* Clock.currentTimeMillis,
  });
  if (!alreadyDeleting) {
    yield* Sandboxes.use((sandboxes) => sandboxes.delete({ provider: machine.sandboxProvider, sandboxId: machine.sandboxId }));
  }
  if (machine.sandboxProvider === "e2b") {
    yield* runAfter(0, internal.sandboxCostActions.syncOneSandboxCost, { sandboxId: machine.sandboxId, finalize: true });
  }
});
