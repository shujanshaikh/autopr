"use node";

import { keepSandboxAwake, projectRepositoryPath, runWorkspaceSetup, Sandboxes, shellQuote } from "@autopr/agent/sandbox";
import { v } from "convex/values";
import { Clock, Duration, Effect } from "effect";

import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { type ActionContext, runMutation, runQuery } from "./lib/action";
import type { ConvexFailure } from "./lib/errors";
import { runNodeAction } from "./lib/nodeRuntime";
import { connectProjectSandbox, deleteThreadMachine, runGit } from "./lib/projectSandbox";
import { sandboxCommandText } from "./lib/sandboxCommandOutput";
import { isMissingSandbox, THREAD_MACHINE_IDLE_DELETE_MS } from "./lib/threadMachine";

const SNAPSHOT_SETUP_BUDGET = Duration.minutes(4);
const IDLE_CLEANUP_BATCH = 50;

const snapshotName = (projectId: string, now: number) =>
  `autopr-setup-${projectId.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}-${now}`;

const buildSnapshot = Effect.fnUntraced(function* (key: { authorId: string; projectId: string }, attemptId: string) {
  const source = yield* runQuery(internal.projects.getSetupSnapshotSourceInternal, key);
  const target = { sandboxId: source.sandboxId, sandboxProvider: source.sandboxProvider };
  const session = yield* connectProjectSandbox(target);
  const repository = projectRepositoryPath(source);
  const read = (command: string) => runGit(session, `cd ${shellQuote(repository)} && ${command}`).pipe(Effect.map(sandboxCommandText));
  const baseBranch = yield* read("git branch --show-current");
  const baseSha = yield* read("git rev-parse HEAD");
  const setupHash = yield* read("if [ -f .autopr/setup.sh ]; then git hash-object -- .autopr/setup.sh; else echo none; fi");
  const current = source.setupSnapshot;
  if (current?.provider === source.sandboxProvider && current.setupHash === setupHash && current.baseSha === baseSha) {
    return undefined;
  }

  const setup = yield* Effect.scoped(Effect.gen(function* () {
    yield* keepSandboxAwake(session.sandbox);
    return yield* runWorkspaceSetup({ ...session, workDir: repository }).pipe(Effect.timeout(SNAPSHOT_SETUP_BUDGET));
  }));
  if (setup.status === "failed") {
    yield* Effect.logWarning("Workspace setup failed on the base machine; not taking a setup snapshot", setup);
    return undefined;
  }

  if (target.sandboxProvider === "daytona") {
    yield* runMutation(internal.projects.markSetupSnapshotBaseStoppedInternal, { ...key, attemptId });
  }
  const now = yield* Clock.currentTimeMillis;
  const snapshotId = yield* Sandboxes.use((sandboxes) => sandboxes.snapshot({ provider: target.sandboxProvider, sandboxId: target.sandboxId }, snapshotName(source.projectId, now)));
  if (!snapshotId) return undefined;
  return { snapshotId, provider: source.sandboxProvider, setupHash, baseBranch: baseBranch || baseSha, baseSha, createdAt: now };
});

export const buildSetupSnapshot = internalAction({
  args: { authorId: v.string(), projectId: v.string() },
  returns: v.null(),
  handler: (ctx, args): Promise<null> => runNodeAction(ctx, Effect.gen(function* () {
    const attemptId = crypto.randomUUID();
    const claimed = yield* runMutation(internal.projects.claimSetupSnapshotBuildInternal, { ...args, attemptId });
    if (!claimed) return null;

    const snapshot = yield* buildSnapshot(args, attemptId).pipe(
      Effect.catch((error) => Effect.logWarning("Could not build the project setup snapshot", error).pipe(Effect.as(undefined))),
    );
    const finished = yield* runMutation(internal.projects.finishSetupSnapshotBuildInternal, { ...args, attemptId, snapshot });
    const discarded = finished.recorded ? finished.replaced : snapshot;
    if (discarded) {
      yield* Sandboxes.use((sandboxes) => sandboxes.deleteSnapshot(discarded.provider, discarded.snapshotId)).pipe(
        Effect.catch((error) => Effect.logWarning("Could not delete an unused setup snapshot", error)),
      );
    }
    return null;
  })),
});

export const cleanupIdleThreadMachines: Effect.Effect<null, ConvexFailure, ActionContext | Sandboxes> = Effect.gen(function* () {
  const idleSince = (yield* Clock.currentTimeMillis) - THREAD_MACHINE_IDLE_DELETE_MS;
  const idle = yield* runQuery(internal.threads.listIdleThreadMachinesInternal, { idleSince, limit: IDLE_CLEANUP_BATCH });
  yield* Effect.forEach(idle, (machine) => Effect.gen(function* () {
    const { threadId } = machine;
    const key = { threadId, sandboxId: machine.sandboxId ?? undefined, idleSince };
    const defer = (activeAt?: number, attemptId?: string) =>
      runMutation(internal.threads.deferIdleThreadMachineDeletionInternal, { ...key, activeAt, attemptId });
    if (machine.sandboxId === null) {
      yield* defer();
      return;
    }
    const { sandboxId, sandboxProvider } = machine;
    const status = yield* Sandboxes.use((sandboxes) =>
      sandboxes.status({ provider: sandboxProvider, sandboxId })).pipe(
      Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.succeed({ status: "unknown" as const, rawState: "deleted" })),
      Effect.tapError(() => defer(idleSince - 1)),
    );
    const alreadyDeleting = isMissingSandbox(status.rawState);
    if (!alreadyDeleting && status.status !== "stopped" && status.status !== "archived") {
      yield* defer(yield* Clock.currentTimeMillis);
      return;
    }
    const attempt = { threadId, sandboxId, attemptId: crypto.randomUUID() };
    const claimed = yield* runMutation(internal.threads.claimIdleThreadMachineDeletionInternal, { ...attempt, idleSince });
    if (!claimed) {
      yield* defer(idleSince - 1);
      return;
    }
    yield* deleteThreadMachine(machine, { alreadyDeleting }).pipe(
      Effect.tapError(() => defer(idleSince - 1, attempt.attemptId)),
    );
    yield* runMutation(internal.threads.markThreadMachineDeletedInternal, attempt);
  }).pipe(Effect.catch((error) => Effect.logWarning("Could not delete an idle thread machine", error))), {
    concurrency: 4,
    discard: true,
  });
  return null;
});

export const deleteIdleThreadMachines = internalAction({
  args: {},
  returns: v.null(),
  handler: (ctx): Promise<null> => runNodeAction(ctx, cleanupIdleThreadMachines),
});
