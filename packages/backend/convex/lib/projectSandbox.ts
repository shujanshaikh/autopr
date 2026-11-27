"use node";

import {
  type SandboxError,
  runSandboxCommand,
  sandboxDefaultWorkDir,
  Sandboxes,
  type SandboxSession,
} from "@autopr/agent/sandbox";
import { isNativeSandboxProvider, sandboxProviderLabel, type SandboxProvider } from "@autopr/config/sandbox-providers";
import { Effect, Schema } from "effect";

import { internal } from "../_generated/api";
import { type ActionContext, runMutation } from "./action";
import { ClientError, type ConvexFailure } from "./errors";
import { sandboxCommandText } from "./sandboxCommandOutput";

/** A project sandbox that has finished provisioning. */
export type ProjectSandbox = { sandboxId: string; sandboxProvider: SandboxProvider };

const GIT_COMMAND_TIMEOUT_SECONDS = 120;

/** A sandbox command exited non-zero. `message` is its output. */
export class SandboxCommandFailed extends Schema.TaggedError<SandboxCommandFailed>()("SandboxCommandFailed", {
  message: Schema.String,
  exitCode: Schema.Number,
}) {}

/**
 * Refreshes E2B usage right away after an action resumes or pauses a sandbox.
 * Agent turns and git routes resume sandboxes too; the cost sync cron covers those.
 */
export const syncE2BUsage = (
  project: ProjectSandbox,
  running: boolean,
): Effect.Effect<void, ConvexFailure, ActionContext> =>
  project.sandboxProvider === "e2b"
    ? runMutation(internal.sandboxCosts.requestE2BUsageSyncInternal, { sandboxId: project.sandboxId, running })
      .pipe(Effect.asVoid)
    : Effect.void;

/** Starts or resumes the project sandbox with Sandbox SDK attached, for git and terminal work. */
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

/** Runs a git command. A non-zero exit fails with its output, unless `allowFailure`. */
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

/** Desktop, previews, and project env vars exist only on Daytona and E2B. */
export const requireNativeProvider = (provider: SandboxProvider, feature: string) =>
  isNativeSandboxProvider(provider)
    ? Effect.void
    : Effect.fail(new ClientError({
        code: "SANDBOX_FEATURE_UNAVAILABLE",
        message: `${sandboxProviderLabel(provider)} sandboxes do not support ${feature}.`,
      }));
