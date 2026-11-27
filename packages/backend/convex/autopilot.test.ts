import { describe, expect, it } from "vite-plus/test";

import { observe, setEnabled, settleWake, threadsForPullRequest } from "./autopilot";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { AUTOPR_SERVER_ISSUER, AUTOPR_SERVER_SUBJECT } from "./lib/serverIdentity";
import { markPullRequestCreated, markRunFinishedFromAgentInternal } from "./threads";

const created = handlerOf(markPullRequestCreated);
const lookup = handlerOf(threadsForPullRequest);
const observed = handlerOf(observe);
const settled = handlerOf(settleWake);
const toggled = handlerOf(setEnabled);
const finished = handlerOf(markRunFinishedFromAgentInternal);

function context() {
  const { db, rows } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner", repoFullName: "Acme/App", repoOwner: "Acme", repoName: "App" }],
    threads: [{ threadId: "thread-1", projectId: "project-1", authorId: "owner" }],
    messages: [{ messageId: "assistant-1", threadId: "thread-1", projectId: "project-1", authorId: "owner", role: "assistant", agentPersistenceTokenHash: "hash" }],
  });
  const as = (identity: { subject: string; issuer?: string } | null) => ({ db, auth: { getUserIdentity: async () => identity } });
  return {
    owner: as({ subject: "owner", issuer: "https://api.workos.com/" }),
    server: as({ subject: AUTOPR_SERVER_SUBJECT, issuer: AUTOPR_SERVER_ISSUER }),
    stranger: as({ subject: AUTOPR_SERVER_SUBJECT, issuer: "https://api.workos.com/" }),
    thread: () => rows("threads")[0]!,
  };
}

const ciFailed = { status: "needs_fix", reason: "ci" } as const;
const ciWake = { kind: "ci", key: "ci:a1" } as const;

describe("autopilot", () => {
  it("turns on for pull requests Autopr opens and maps the repository and number back to the thread", async () => {
    const { owner, server, stranger } = context();
    await created(owner, { threadId: "thread-1", branch: "feature", url: "https://github.com/Acme/App/pull/7", number: 7 });
    expect(await lookup(server, { repository: "acme/app", number: 7 })).toEqual([{ threadId: "thread-1", authorId: "owner" }]);
    expect(await lookup(server, { repository: "acme/app", number: 8 })).toEqual([]);
    await expect(lookup(stranger, { repository: "acme/app", number: 7 })).rejects.toThrow();
  });

  it("queues a wake behind an active run and hands it back when that run finishes", async () => {
    const { owner, thread } = context();
    await created(owner, { threadId: "thread-1", branch: "feature", url: "u", number: 7 });
    thread().currentRunId = "run-user";
    expect(await observed(owner, { threadId: "thread-1", headSha: "a1", readiness: ciFailed, candidates: [ciWake] }))
      .toEqual({ action: "queue" });
    expect(thread().autopilot).toMatchObject({ readiness: ciFailed });
    expect(await finished(owner, { threadId: "thread-1", assistantMessageId: "assistant-1", tokenHash: "hash", runId: "run-user" }))
      .toEqual({ threadId: "thread-1", authorId: "owner", pullRequestKey: "acme/app#7", automatic: false });
    expect(await observed(owner, { threadId: "thread-1", headSha: "a1", readiness: ciFailed, candidates: [ciWake] }))
      .toEqual({ action: "start", wake: ciWake });
  });

  it("records the automatic run, and a busy start goes back to pending without spending a turn", async () => {
    const { owner, thread } = context();
    await created(owner, { threadId: "thread-1", branch: "feature", url: "u", number: 7 });
    await observed(owner, { threadId: "thread-1", headSha: "a1", readiness: ciFailed, candidates: [ciWake] });
    await settled(owner, { threadId: "thread-1", key: ciWake.key, outcome: { status: "busy" } });
    expect(thread().autopilot).toMatchObject({ pendingWake: true, turns: 0, handledWakeKeys: [] });
    await observed(owner, { threadId: "thread-1", headSha: "a1", readiness: ciFailed, candidates: [ciWake] });
    await settled(owner, { threadId: "thread-1", key: ciWake.key, outcome: { status: "started", runId: "run-auto" } });
    expect(await finished(owner, { threadId: "thread-1", assistantMessageId: "assistant-1", tokenHash: "hash", runId: "run-auto" }))
      .toEqual({ threadId: "thread-1", authorId: "owner", pullRequestKey: "acme/app#7", automatic: true });
  });

  it("stops waking when the user turns autopilot off", async () => {
    const { owner, server } = context();
    await created(owner, { threadId: "thread-1", branch: "feature", url: "u", number: 7 });
    await toggled(owner, { threadId: "thread-1", enabled: false });
    expect(await lookup(server, { repository: "acme/app", number: 7 })).toEqual([]);
    expect(await observed(owner, { threadId: "thread-1", headSha: "a1", readiness: ciFailed, candidates: [ciWake] }))
      .toEqual({ action: "none" });
  });
});
