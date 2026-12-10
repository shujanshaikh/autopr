import "@tanstack/react-start/server-only";

import { SubagentError, type SubagentPort } from "@autopr/agent";
import { keepSandboxAwake, Sandboxes, shellQuote } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import type { SubagentSummary } from "@autopr/backend/convex/lib/subagent";
import {
  fromParentMetadata,
  resolveSubagentPath,
  subagentLabel,
  subagentReportMetadata,
  type SubagentPlacement,
} from "@autopr/shared/subagent";
import { activeRun } from "@autopr/shared/thread-run";
import { Cause, Clock, Effect, Schedule } from "effect";
import type { HttpServerRequest } from "effect/http";
import { nanoid } from "nanoid";

import { stopAgentRun } from "#/lib/agent-run-stop-server";
import { startThreadAgentTurn } from "#/lib/agent-turn-start-server";
import { ApiError, loadThread, resolveThreadWorkspace, threadSandbox } from "#/lib/api-route-server";
import { asOwner } from "#/lib/autopilot-server";
import { ConvexServer } from "#/lib/convex-server";
import { failureMessage, resolveModelChoice, shipThreadPullRequest } from "#/lib/pilot-server";
import { crewTranscript, reportedTurn } from "#/lib/pilot-report";
import { openSandboxRepo } from "#/lib/sandbox-git-server";
import { type ServerServices, ServerRuntime } from "#/lib/server-runtime";
import { describeSubagent, formatSubagents, subagentDiffText, subagentReportText } from "#/lib/subagent-report";
import { triggerSubagentWake } from "#/lib/subagent-trigger";

export interface SubagentOwner {
  readonly authorId: string;
  readonly organizationId?: string | undefined;
}

export interface SubagentParent {
  readonly projectId: string;
  readonly threadId: string;
  readonly path?: string | undefined;
  readonly sandboxId?: string | undefined;
}

export interface SubagentWake {
  readonly threadId: string;
  readonly authorId: string;
  readonly organizationId?: string;
  readonly retry?: number;
}

export const MAX_SUBAGENT_WAKE_RETRIES = 2;

const DIFF_SCRIPT = (baseBranch: string) => [
  `base=$(git merge-base HEAD ${shellQuote(`refs/remotes/origin/${baseBranch}`)} 2>/dev/null || git rev-parse HEAD)`,
  `untracked=$(git ls-files --others --exclude-standard)`,
  `if [ -n "$untracked" ]; then echo "Untracked files:"; echo "$untracked"; echo; fi`,
  `git diff --stat "$base"`,
  "echo",
  `git diff "$base"`,
  `git ls-files --others --exclude-standard -z | xargs -0 -r -n1 git diff --no-index -- /dev/null || true`,
].join("\n");

const sendToSubagent = (parent: SubagentParent, subagent: Pick<SubagentSummary, "threadId" | "path">, text: string) =>
  startThreadAgentTurn({ projectId: parent.projectId, threadId: subagent.threadId }, {
    message: {
      id: nanoid(),
      role: "user",
      parts: [{ type: "text", text }],
      metadata: fromParentMetadata(subagent.path),
    },
  });

const placementText = (placement: SubagentPlacement, subagent: SubagentSummary | undefined, parent: SubagentParent) =>
  placement === "shared"
    ? `on your machine${parent.sandboxId ? ` (machine ${parent.sandboxId})` : ""}`
    : [
        "on a fresh machine",
        subagent?.sandboxId ? `(machine ${subagent.sandboxId})` : undefined,
        subagent?.branch ? `on branch ${subagent.branch} from ${subagent.baseBranch ?? "the base branch"}` : undefined,
      ].filter(Boolean).join(" ");

const readDiff = Effect.fn("subagent.readDiff")(function* (projectId: string, subagent: SubagentSummary) {
  const convex = yield* ConvexServer;
  const { thread } = yield* loadThread({ projectId, threadId: subagent.threadId });
  const sandbox = yield* threadSandbox(thread);
  yield* convex.mutation(api.threads.reserveThreadSandbox, { threadId: thread.threadId, sandboxId: sandbox.sandboxId });
  const workspace = yield* resolveThreadWorkspace(thread);
  const machine = yield* Sandboxes.use((sandboxes) => sandboxes.connect(sandbox));
  yield* keepSandboxAwake(machine.sandbox);
  const repo = yield* openSandboxRepo({ ...sandbox, path: workspace.worktreePath });
  const result = yield* repo.run(DIFF_SCRIPT(workspace.baseBranch));
  return subagentDiffText(subagent, result.output);
}, Effect.scoped);

export function makeSubagentPort(owner: SubagentOwner, parent: SubagentParent): SubagentPort {
  const run = <A, E>(
    fallback: string,
    effect: Effect.Effect<A, E, ServerServices | HttpServerRequest.HttpServerRequest>,
  ) => Effect.tryPromise({
    try: (signal) => ServerRuntime.runPromise(effect.pipe(asOwner(owner)), { signal }),
    catch: (cause) => new SubagentError({ message: failureMessage(cause, fallback), cause }),
  });
  const list = ConvexServer.use((convex) => convex.query(api.subagents.list, { threadId: parent.threadId }));
  const find = (ref: string) => Effect.gen(function* () {
    const path = resolveSubagentPath(parent.path, ref);
    const subagent = path ? (yield* list).find((candidate) => candidate.path === path) : undefined;
    if (!subagent) {
      return yield* new ApiError({ status: 404, code: "SUBAGENT_NOT_FOUND", message: `You have no Subagent ${ref}. Use subagent_list to see yours.` });
    }
    return subagent;
  });
  const fails = (subagent: SubagentSummary, message: string) =>
    Effect.fail(new ApiError({ status: 409, code: "SUBAGENT_UNAVAILABLE", message: `${subagentLabel(subagent.path)} ${message}` }));

  return {
    draft: ({ title, prompt, model, subagent: ref }) => run("Could not draft the subagent.", Effect.gen(function* () {
      const convex = yield* ConvexServer;
      if (ref) {
        const draft = yield* find(ref);
        if (model) return yield* fails(draft, "keeps the model it was drafted with. Draft a new subagent to use another model.");
        yield* convex.mutation(api.subagents.revise, { threadId: draft.threadId, title, prompt });
        return `Revised the draft of ${subagentLabel(draft.path)} "${title}". Start it with subagent_start when it is ready.`;
      }
      const choice = yield* resolveModelChoice(model);
      if (choice === null) {
        return yield* new ApiError({ status: 400, code: "UNKNOWN_MODEL", message: `"${model}" is not a model this workspace can run.` });
      }
      const drafted = yield* convex.mutation(api.subagents.draft, { parentThreadId: parent.threadId, title, prompt, ...choice });
      return `Drafted ${subagentLabel(drafted.path)} "${title}". It does nothing until you start it with subagent_start.`;
    })),

    start: ({ subagent: ref, placement, stackOn }) => run("Could not start the subagent.", Effect.gen(function* () {
      const convex = yield* ConvexServer;
      const subagent = yield* find(ref);
      if (subagent.status !== "draft") return yield* fails(subagent, "has already started. Send it a message with subagent_message instead.");
      const base = stackOn ? yield* find(stackOn) : undefined;
      yield* convex.mutation(api.subagents.place, {
        threadId: subagent.threadId,
        placement,
        ...(base ? { stackOnThreadId: base.threadId } : {}),
      });
      const started = yield* Effect.result(sendToSubagent(parent, subagent, subagent.prompt));
      const placed = (yield* list).find((candidate) => candidate.threadId === subagent.threadId);
      const where = placementText(placement, placed, parent);
      return started._tag === "Success"
        ? `Started ${subagentLabel(subagent.path)} "${subagent.title}" ${where}. Its final summary arrives as a message when it finishes; do not wait or poll for it.`
        : `Placed ${subagentLabel(subagent.path)} ${where}, but its first turn did not start: ${failureMessage(started.failure, "unknown error")} Send its prompt again with subagent_message.`;
    })),

    message: ({ subagent: ref, message }) => run("Could not message the subagent.", Effect.gen(function* () {
      const subagent = yield* find(ref);
      if (subagent.status === "draft") return yield* fails(subagent, "is still a draft. Start it with subagent_start.");
      if (subagent.status === "working") return yield* fails(subagent, "is still working. Wait for its report, or stop it first.");
      yield* sendToSubagent(parent, subagent, message);
      return `Sent to ${subagentLabel(subagent.path)} "${subagent.title}". Its report arrives as a message when it finishes.`;
    })),

    read: ({ subagent: ref, messages }) => run("Could not read the subagent.", Effect.gen(function* () {
      const subagent = yield* find(ref);
      if (subagent.status === "draft") return `${describeSubagent(subagent)}\n\nDraft prompt:\n${subagent.prompt}`;
      const rows = yield* ConvexServer.use((convex) => convex.action(api.messages.listByThreadHydrated, { threadId: subagent.threadId }));
      return [describeSubagent(subagent), crewTranscript(rows, messages)].join("\n\n");
    })),

    list: () => run("Could not list the subagents.", Effect.map(list, formatSubagents)),

    stop: ({ subagent: ref }) => run("Could not stop the subagent.", Effect.gen(function* () {
      const subagent = yield* find(ref);
      const thread = yield* ConvexServer.use((convex) => convex.query(api.threads.get, { threadId: subagent.threadId }));
      const running = activeRun(thread);
      if (!running) return `${subagentLabel(subagent.path)} is not working.`;
      yield* stopAgentRun({ projectId: parent.projectId, threadId: subagent.threadId, runId: running.runId });
      return `Stopped ${subagentLabel(subagent.path)}. It is idle until you message it.`;
    })),

    diff: ({ subagent: ref }) => run("Could not read the subagent's changes.", Effect.gen(function* () {
      const subagent = yield* find(ref);
      if (subagent.placement !== "fresh") return yield* fails(subagent, "has no machine of its own, so it has no changes to show.");
      return yield* readDiff(parent.projectId, subagent);
    })),

    openPullRequest: ({ subagent: ref, draft }) => run("Could not open the pull request.", Effect.gen(function* () {
      const subagent = yield* find(ref);
      if (subagent.placement !== "fresh") return yield* fails(subagent, "works on your machine, so it has no branch of its own to ship.");
      if (subagent.status === "working") return yield* fails(subagent, "is still working. Wait for its report.");
      return yield* shipThreadPullRequest({ projectId: parent.projectId, threadId: subagent.threadId }, draft);
    })),
  };
}

export const runSubagentWake = Effect.fn("runSubagentWake")(function* (wake: SubagentWake) {
  const convex = yield* ConvexServer;
  const pending = yield* convex.query(api.subagents.pendingReports, { threadId: wake.threadId });
  if (!pending || pending.reports.length === 0) return;
  const reports = yield* Effect.forEach(pending.reports, (report) =>
    convex.action(api.messages.listByThreadHydrated, { threadId: report.threadId }).pipe(
      Effect.map((messages) => reportedTurn(messages, report.reportedAt)),
      Effect.catch((error) => Effect.as(Effect.logWarning("Could not read a subagent's last message", error), {})),
      Effect.map((turn) => ({ ...report, ...turn })),
    ), { concurrency: 4 });
  const messageId = nanoid();
  const started = yield* Effect.result(startThreadAgentTurn({ projectId: pending.projectId, threadId: wake.threadId }, {
    message: {
      id: messageId,
      role: "user",
      parts: [{ type: "text", text: subagentReportText(reports) }],
      metadata: subagentReportMetadata(reports.map((report) => ({
        threadId: report.threadId,
        path: report.path,
        title: report.title,
        status: report.status,
        reportedAt: report.reportedAt,
        ...(report.pullRequest ? { pullRequest: { number: report.pullRequest.number, url: report.pullRequest.url } } : {}),
      }))),
    },
  }));
  if (started._tag === "Success") return;
  const expected = started.failure instanceof ApiError
    && (started.failure.code === "AGENT_RUN_ACTIVE" || started.failure.code === "SUBAGENT_WAKE_STALE");
  if (expected) return;
  yield* Effect.logWarning("The thread could not start a turn for its subagent reports", started.failure);
  yield* convex.mutation(api.subagents.restoreReports, {
    threadId: wake.threadId,
    messageId,
    reports: pending.reports.map(({ threadId, reportedAt }) => ({ threadId, reportedAt })),
  });
  const retry = (wake.retry ?? 0) + 1;
  const rescheduled = retry <= MAX_SUBAGENT_WAKE_RETRIES && (yield* Effect.tryPromise(() => triggerSubagentWake({ ...wake, retry })).pipe(
    Effect.retry({ times: 2, schedule: Schedule.exponential("1 second") }),
    Effect.as(true),
    Effect.catch((error) => Effect.as(Effect.logWarning("Could not schedule another subagent wake", error), false)),
  ));
  if (rescheduled) return;
  yield* convex.mutation(api.threads.recordAgentRunIssue, {
    threadId: wake.threadId,
    neverLaunched: true,
    issue: {
      runId: `subagent-wake-${nanoid()}`,
      message: `Subagent reports are waiting, but this thread could not start a turn: ${failureMessage(started.failure, "check its model connection and its machine.")}`,
      occurredAt: yield* Clock.currentTimeMillis,
    },
  });
}, (effect, wake) => effect.pipe(
  asOwner(wake),
  Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
    ? Effect.failCause(cause)
    : Effect.logError("Could not deliver subagent reports", Cause.squash(cause))),
));
