import "@tanstack/react-start/server-only";

import { keepSandboxAwake, readSandboxEnvironmentRevision, SANDBOX_HOME, Sandboxes, shellQuote } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { ProjectRecord } from "@autopr/backend/convex/lib/projectListRow";
import { hasOwnMachine, machineOwnerId } from "@autopr/backend/convex/lib/subagent";
import { isMissingSandbox, setupSnapshotStale, THREAD_MACHINE_CONTEXT, threadMachineTarget } from "@autopr/backend/convex/lib/threadMachine";
import { readyThreadWorktree } from "@autopr/backend/convex/lib/threadWorktree";
import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { Cause, Clock, Duration, Effect, Fiber, Option } from "effect";

import { ApiError, loadThread, orApiError, resolveThreadWorkspace, threadSandbox } from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { currentUserGithubToken, GithubApp, safeErrorMessage } from "#/lib/github-oauth-server";
import { openInspectedSandboxRepo, openSandboxRepo, SandboxGitCommandError } from "#/lib/sandbox-git-server";
import { checkoutThreadBranch, renameCheckedOutBranch } from "#/lib/thread-checkout-server";
import { SETUP_SNAPSHOT_TASK_ID } from "#/lib/trigger-agent-contract";
import { WorkOSSession } from "#/lib/workos-session";
import type { setupSnapshotTask } from "#/trigger/setup-snapshot";

type Claim = Extract<
  Effect.Success<ReturnType<typeof provisionThreadMachine>>,
  { status: "claimed" }
>;

const provisionThreadMachine = (projectId: string, threadId: string) =>
  ConvexServer.use((convex) => convex.action(api.projectActions.provisionThreadMachine, { projectId, threadId }));

const repositoryToken = (fullName: string) =>
  Effect.option(GithubApp.use((app) => app.repositoryTokenForFullName(fullName)).pipe(
    Effect.catch(() => currentUserGithubToken),
  )).pipe(Effect.map(Option.getOrUndefined));

const BASE_CHECK_BUDGET = Duration.seconds(30);
const BASE_FETCH_COMMAND_SECONDS = 20;

const fetchLatestBase = Effect.fnUntraced(function* (
  project: ProjectRecord,
  sandboxId: string,
  workspace: { worktreePath: string; baseBranch: string },
) {
  const repo = yield* openSandboxRepo({ sandboxId, path: workspace.worktreePath });
  const token = yield* repositoryToken(project.repoFullName);
  const { baseBranch } = workspace;
  const refspec = shellQuote(`+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`);
  const fetched = yield* repo.withGitAuth(token, (env) => repo.run(
    `timeout -k 5 ${BASE_FETCH_COMMAND_SECONDS} git fetch --no-tags --no-write-fetch-head --no-recurse-submodules --refmap= --force origin ${refspec}`,
    { env },
  ));
  const unfetched = (output: string) => new SandboxGitCommandError({ message: `Could not fetch ${baseBranch}.`, diagnostics: repo.redact(output) });
  if (fetched.exitCode !== 0) return yield* unfetched(fetched.output);
  const counted = yield* repo.git(`rev-list --count ${shellQuote(`HEAD..refs/remotes/origin/${baseBranch}`)}`, { allowFailure: true });
  const missing = counted.stdout.trim();
  if (counted.exitCode !== 0 || !/^\d+$/.test(missing)) return yield* unfetched(counted.output);
  const ref = `refs/remotes/origin/${baseBranch}`;
  const reading = `To read the fetched code exactly, use \`git show ${ref}:<path>\` and \`git grep <pattern> ${ref}\`.`;
  return missing === "0"
    ? `origin/${baseBranch} was fetched just now, and this checkout has every commit on it. ${reading}`
    : `origin/${baseBranch} was fetched just now and has ${missing} ${missing === "1" ? "commit" : "commits"} that this checkout does not. ${reading}`;
});

export const latestBaseNote = Effect.fn("latestBaseNote")(function* (params: { projectId: string; threadId: string }) {
  const checking = yield* Effect.forkDetach(Effect.gen(function* () {
    const { project, thread } = yield* loadThread(params);
    const sandbox = yield* threadSandbox(thread);
    return yield* fetchLatestBase(project, sandbox.sandboxId, yield* resolveThreadWorkspace(thread));
  }));
  return yield* Fiber.join(checking).pipe(
    Effect.timeout(BASE_CHECK_BUDGET),
    Effect.onError(() => Effect.forkDetach(Fiber.interrupt(checking))),
    Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
      ? Effect.failCause(cause)
      : Effect.as(
          Effect.logWarning("Could not check the Pilot's base branch", Cause.squash(cause)),
          "The latest base branch could not be fetched this turn, so this checkout may be behind it.",
        )),
  );
});

const requestSetupSnapshot = Effect.fnUntraced(function* (project: ProjectRecord, setupHash: string, claim: Claim) {
  if (claim.baseBranch !== project.defaultBranch) return;
  if (!setupSnapshotStale(project, setupHash, yield* Clock.currentTimeMillis)) return;
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  yield* Effect.tryPromise(async () => tasks.trigger<typeof setupSnapshotTask>(SETUP_SNAPSHOT_TASK_ID, {
    authorId: auth.user.id,
    organizationId: auth.organizationId,
    projectId: project.projectId,
    baseBranch: claim.baseBranch,
  }, {
    idempotencyKey: await idempotencyKeys.create(
      ["setup-snapshot", project.projectId, setupHash, project.setupSnapshot?.snapshotId ?? "none"],
      { scope: "global" },
    ),
    idempotencyKeyTTL: "1h",
  }));
});

const currentMachineWorkspace = Effect.fn("currentMachineWorkspace")(function* (project: ProjectRecord, thread: Doc<"threads">) {
  const machine = threadMachineTarget(thread);
  if (!machine || !hasOwnMachine(thread) || !readyThreadWorktree(thread)) return null;
  const convex = yield* ConvexServer;
  const sandboxes = yield* Sandboxes;
  const [status] = yield* Effect.all([
    sandboxes.status(machine.sandboxId),
    convex.mutation(api.threads.reserveThreadSandbox, { threadId: thread.threadId, sandboxId: machine.sandboxId }),
  ], { concurrency: "unbounded" });
  if (isMissingSandbox(status.rawState)) return null;
  const connection = yield* sandboxes.connect(machine);
  const [currentProject, current, installedRevision] = yield* Effect.all([
    convex.query(api.projects.get, { projectId: project.projectId }),
    convex.query(api.threads.get, { threadId: thread.threadId }),
    readSandboxEnvironmentRevision({ ...connection, workDir: SANDBOX_HOME }),
  ], { concurrency: "unbounded" });
  if (!currentProject || current?.projectId !== project.projectId) return null;
  if (threadMachineTarget(current)?.sandboxId !== machine.sandboxId) return null;
  const projectRevision = currentProject.sandboxEnvironmentRevision ?? 0;
  if (projectRevision === 0 && currentProject.sandboxEnvironmentVariables?.length) return null;
  return installedRevision === projectRevision + (current.sandboxEnvironmentRevision ?? 0) ? readyThreadWorktree(current) : null;
}, Effect.catch((error) => Effect.as(
  Effect.logWarning("Could not confirm the thread machine is ready; provisioning will check it", error),
  null,
)));

const prepareOwnedMachine = Effect.fnUntraced(function* (project: ProjectRecord, thread: Doc<"threads">) {
  const convex = yield* ConvexServer;
  const current = yield* currentMachineWorkspace(project, thread);
  if (current) return { workspace: current, note: undefined };
  const provisioned = yield* provisionThreadMachine(project.projectId, thread.threadId);
  if (provisioned.status === "ready") return { workspace: provisioned.workspace, note: undefined };
  if (provisioned.status === "provisioning") {
    return yield* new ApiError({
      status: 409,
      code: "THREAD_MACHINE_PREPARING",
      message: "This thread's machine is still being prepared. Try again in a moment.",
    });
  }

  const claim = provisioned;
  const checkedOut = yield* Effect.gen(function* () {
    const [latest, token, { sandbox }] = yield* Effect.all([
      convex.query(api.threads.get, { threadId: thread.threadId }),
      repositoryToken(project.repoFullName),
      Sandboxes.use((sandboxes) => sandboxes.connect({ sandboxId: claim.sandboxId })),
    ], { concurrency: "unbounded" });
    yield* keepSandboxAwake(sandbox);
    const repo = yield* openInspectedSandboxRepo(sandbox, claim.worktreePath);
    const target = { ...claim, featureBranch: latest?.featureBranch ?? claim.featureBranch };
    const checkedOut = yield* checkoutThreadBranch(repo, project, latest ?? thread, target, token);
    const complete = (featureBranch: string) => convex.mutation(api.threads.completeThreadMachineSetup, {
      threadId: thread.threadId,
      attemptId: claim.attemptId,
      sandboxId: claim.sandboxId,
      worktreePath: claim.worktreePath,
      featureBranch,
      headSha: checkedOut.headSha,
      upstreamBranch: checkedOut.upstreamBranch,
    });
    let { featureBranch } = target;
    let completed = yield* complete(featureBranch);
    if (completed.status === "renamed") {
      yield* renameCheckedOutBranch(repo, featureBranch, completed.featureBranch);
      featureBranch = completed.featureBranch;
      completed = yield* complete(featureBranch);
    }
    if (completed.status !== "ready") {
      return yield* new ApiError({ status: 409, code: "THREAD_MACHINE_CHANGED", message: "The thread machine changed. Try again." });
    }
    return { ...checkedOut, featureBranch };
  }).pipe(
    Effect.scoped,
    Effect.onError((cause) => convex.mutation(api.threads.failThreadMachineSetup, {
      threadId: thread.threadId,
      attemptId: claim.attemptId,
      sandboxId: claim.sandboxId,
      error: safeErrorMessage(Cause.squash(cause), "Could not prepare the thread machine."),
    }).pipe(Effect.ignore)),
    orApiError({ status: 409, code: "THREAD_MACHINE_SETUP_FAILED", message: "Could not prepare this thread's machine. Try again." }),
  );
  const replaced = thread.headSha ? "This thread's previous machine was deleted, so a new one was created." : undefined;
  yield* requestSetupSnapshot(project, checkedOut.setupHash, claim).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not request a project setup snapshot", cause)),
  );
  return {
    workspace: {
      baseBranch: claim.baseBranch,
      featureBranch: checkedOut.featureBranch,
      worktreePath: claim.worktreePath,
      headSha: checkedOut.headSha,
      upstreamBranch: checkedOut.upstreamBranch,
    },
    note: [replaced, checkedOut.note].filter(Boolean).join(" ") || undefined,
  };
});

export function environmentContext(
  project: Pick<ProjectRecord, "sandboxEnvironmentVariables">,
  thread: Pick<Doc<"threads">, "sandboxEnvironmentVariables">,
) {
  const names = [...new Set([...project.sandboxEnvironmentVariables ?? [], ...thread.sandboxEnvironmentVariables ?? []]
    .map((variable) => variable.envName))].sort();
  return names.length > 0
    ? `Environment variables saved for this thread and loaded into its shells: ${names.join(", ")}. Use them by name; never print, echo, log, or write their values.`
    : undefined;
}

export const prepareThreadMachine = Effect.fn("prepareThreadMachine")(function* (project: ProjectRecord, requested: Doc<"threads">) {
  const convex = yield* ConvexServer;
  const ownerId = machineOwnerId(requested);
  const initial = ownerId ? (yield* convex.query(api.threads.get, { threadId: ownerId })) ?? requested : requested;
  const prepared = yield* prepareOwnedMachine(project, initial).pipe(orApiError({
    status: 409,
    code: "THREAD_MACHINE_NOT_READY",
    message: "Could not prepare this thread's machine. Try again.",
  }));
  const thread = (yield* convex.query(api.threads.get, { threadId: initial.threadId })) ?? initial;
  const sandbox = threadMachineTarget(thread);
  if (!sandbox) return yield* new ApiError({ status: 409, code: "THREAD_MACHINE_NOT_READY", message: "The thread machine is not ready." });
  yield* convex.mutation(api.threads.reserveThreadSandbox, { threadId: thread.threadId, sandboxId: sandbox.sandboxId }).pipe(orApiError({
    status: 409,
    code: "THREAD_MACHINE_UNAVAILABLE",
    message: "The thread machine is busy. Try again shortly.",
  }));
  return {
    thread,
    workspace: prepared.workspace,
    sandbox,
    machineContext: [THREAD_MACHINE_CONTEXT, environmentContext(project, thread), prepared.note].filter(Boolean).join("\n"),
  };
});
