import type { GitWorkflowPhase, GitWorkflowPhaseResult } from "@autopr/backend/convex/lib/gitWorkflow";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  executeResumableGitWorkflow,
  GitWorkflowPhaseError,
  type GitWorkflowJournal,
  type GitWorkflowPhaseHandlers,
} from "./git-workflow-runner";

const allPhases = ["branch", "validate", "commit", "push", "pull_request"] as const;

/** A journal that keeps the latest result of each phase in `results`. */
function journalInto(results: GitWorkflowPhaseResult[]): GitWorkflowJournal<never, never> {
  const record = (result: GitWorkflowPhaseResult) => Effect.sync(() => {
    results.splice(0, results.length, ...results.filter((item) => item.phase !== result.phase), result);
  });
  return {
    phaseStarted: () => Effect.void,
    phaseCompleted: record,
    phaseFailed: record,
  };
}

const toPhaseError = (error: unknown) => error instanceof GitWorkflowPhaseError
  ? error
  : new GitWorkflowPhaseError({ code: "UNEXPECTED", message: String(error) });

function successfulHandlers(calls: GitWorkflowPhase[]): GitWorkflowPhaseHandlers<GitWorkflowPhaseError, never> {
  const handler = (phase: GitWorkflowPhase) => () => Effect.sync(() => {
    calls.push(phase);
    return { summary: `${phase} complete` };
  });
  return {
    branch: handler("branch"),
    validate: handler("validate"),
    commit: handler("commit"),
    push: handler("push"),
    pull_request: handler("pull_request"),
  };
}

const run = (
  results: GitWorkflowPhaseResult[],
  handlers: GitWorkflowPhaseHandlers<GitWorkflowPhaseError, never>,
  options: { action?: "commit_push_create_pr" | "push_create_pr"; checkpoint?: { commitSha?: string; branch?: string } } = {},
) => executeResumableGitWorkflow({
  action: options.action ?? "commit_push_create_pr",
  phaseResults: [...results],
  checkpoint: options.checkpoint ?? {},
  handlers,
  toPhaseError,
  journal: journalInto(results),
});

describe("executeResumableGitWorkflow", () => {
  it.effect.each(allPhases)("retries from the failed %s phase", (failedPhase) => Effect.gen(function* () {
    const results: GitWorkflowPhaseResult[] = [];
    const firstHandlers = successfulHandlers([]);
    firstHandlers[failedPhase] = () => Effect.fail(new GitWorkflowPhaseError({ code: "INJECTED", message: "Injected failure" }));
    const failure = yield* Effect.flip(run(results, firstHandlers));
    assert.strictEqual(failure.code, "INJECTED");
    assert.strictEqual(results.find((result) => result.phase === failedPhase)?.status, "failed");

    const retryCalls: GitWorkflowPhase[] = [];
    yield* run(results, successfulHandlers(retryCalls));

    assert.deepStrictEqual(retryCalls, allPhases.slice(allPhases.indexOf(failedPhase)));
    assert.isTrue(results.every((result) => result.status === "succeeded"));
  }));

  it.effect("records a defect in a phase as that phase's failure", () => Effect.gen(function* () {
    const results: GitWorkflowPhaseResult[] = [];
    const handlers = successfulHandlers([]);
    handlers.commit = () => Effect.die(new Error("boom"));
    const failure = yield* Effect.flip(run(results, handlers));
    assert.strictEqual(failure.code, "UNEXPECTED");
    assert.deepStrictEqual(results.map((result) => [result.phase, result.status]), [
      ["branch", "succeeded"],
      ["validate", "succeeded"],
      ["commit", "failed"],
    ]);
  }));

  it.effect("treats a duplicate completed request as a no-op", () => Effect.gen(function* () {
    const results: GitWorkflowPhaseResult[] = allPhases.map((phase) => ({ phase, status: "succeeded", startedAt: 1, completedAt: 2 }));
    const calls: GitWorkflowPhase[] = [];
    yield* run(results, successfulHandlers(calls), { checkpoint: { commitSha: "abc" } });
    assert.deepStrictEqual(calls, []);
  }));

  it.effect("resumes after reconnect from persisted phase results", () => Effect.gen(function* () {
    const results: GitWorkflowPhaseResult[] = (["branch", "validate", "commit"] as const).map((phase) => ({
      phase,
      status: "succeeded",
      startedAt: 1,
      completedAt: 2,
    }));
    const calls: GitWorkflowPhase[] = [];
    yield* run(results, successfulHandlers(calls), { checkpoint: { commitSha: "abc", branch: "autopr/test" } });
    assert.deepStrictEqual(calls, ["push", "pull_request"]);
  }));

  it.effect("records an existing remote branch and existing PR as idempotent skips", () => Effect.gen(function* () {
    const results: GitWorkflowPhaseResult[] = [];
    const handlers = successfulHandlers([]);
    handlers.push = () => Effect.succeed({
      status: "skipped",
      summary: "Commit abc was already on GitHub",
      pushResult: { commitSha: "abc", remoteSha: "abc", pushed: false, alreadyPushed: true },
    });
    handlers.pull_request = () => Effect.succeed({
      status: "skipped",
      summary: "Found existing pull request #42",
      pullRequestNumber: 42,
      pullRequestUrl: "https://github.com/acme/repo/pull/42",
    });
    const checkpoint = yield* run(results, handlers, { action: "push_create_pr" });
    assert.isTrue(checkpoint.pushResult?.alreadyPushed);
    assert.strictEqual(checkpoint.pullRequestNumber, 42);
    assert.deepStrictEqual(
      results.filter((result) => result.status === "skipped").map((result) => result.phase),
      ["push", "pull_request"],
    );
  }));
});
