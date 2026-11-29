"use node";

import {
  type SandboxError,
  runSandboxCommand,
  SANDBOX_HOME,
  Sandboxes,
  type SandboxSession,
} from "@autopr/agent/sandbox";
import { Clock, Effect, Schema } from "effect";

import { internal } from "../_generated/api";
import { type ActionContext, runAfter, runMutation } from "./action";
import type { ConvexFailure } from "./errors";
import { sandboxCommandText } from "./sandboxCommandOutput";

export type ProjectSandbox = { sandboxId: string };

const GIT_COMMAND_TIMEOUT_SECONDS = 120;

export class SandboxCommandFailed extends Schema.TaggedError<SandboxCommandFailed>()("SandboxCommandFailed", {
  message: Schema.String,
  exitCode: Schema.Number,
}) {}

export const connectProjectSandbox = Effect.fnUntraced(function* (
  project: ProjectSandbox,
): Effect.fn.Return<SandboxSession, SandboxError | ConvexFailure, Sandboxes | ActionContext> {
  const { sandbox, sdk } = yield* Sandboxes.use((sandboxes) => sandboxes.connect({ sandboxId: project.sandboxId }));
  return { sandbox, sdk, workDir: SANDBOX_HOME } satisfies SandboxSession;
});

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

export const deleteSandbox = Effect.fnUntraced(function* (machine: {
  authorId: string;
  projectId: string;
  sandboxId: string;
  sandboxName?: string;
  repoFullName?: string;
  sandboxCreatedAt?: number;
}, { alreadyDeleting = false } = {}): Effect.fn.Return<void, SandboxError | ConvexFailure, Sandboxes | ActionContext> {
  const latestTotalPrice = yield* Sandboxes.use((sandboxes) => sandboxes.usage(machine.sandboxId)).pipe(
    Effect.map((usage) => usage.dollars),
    Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.succeed(undefined)),
  );
  if (latestTotalPrice !== undefined) {
    yield* runMutation(internal.sandboxCosts.recordSyncSuccessInternal, {
      sandboxId: machine.sandboxId,
      totalPrice: latestTotalPrice,
      finalize: false,
    });
  }
  if (!alreadyDeleting) yield* Sandboxes.use((sandboxes) => sandboxes.delete(machine.sandboxId));
  yield* runMutation(internal.sandboxCosts.markPendingFinalizationInternal, {
    authorId: machine.authorId,
    projectId: machine.projectId,
    sandboxId: machine.sandboxId,
    sandboxName: machine.sandboxName,
    repoFullName: machine.repoFullName,
    sandboxCreatedAt: machine.sandboxCreatedAt ?? (yield* Clock.currentTimeMillis),
    latestTotalPrice,
  });
  yield* runAfter(0, internal.sandboxCostActions.syncOneSandboxCost, { sandboxId: machine.sandboxId, finalize: true });
});
