import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import {
  active,
  deleteExpiredInternal,
  hold,
  holdFromAgentInternal,
  recordUsage,
  release,
  releaseFromAgentInternal,
} from "./llmLeases";

const MINUTE = 60_000;

function context(subject = "owner") {
  const { db, rows } = fakeDb({
    threads: [
      { threadId: "thread-1", authorId: "owner", projectId: "project-1" },
      { threadId: "thread-2", authorId: "someone-else", projectId: "project-2" },
    ],
    messages: [{
      messageId: "assistant-1", threadId: "thread-1", authorId: "owner", projectId: "project-1",
      role: "assistant", agentPersistenceTokenHash: "grant-1",
    }],
  });
  return { ctx: { db, auth: { getUserIdentity: async () => ({ subject }) } }, rows };
}

const turn = { threadId: "thread-1", assistantMessageId: "assistant-1", tokenHash: "grant-1" };

describe("model leases", () => {
  beforeEach(() => void vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => void vi.useRealTimers());

  it("honours a machine's token only while a turn holds a lease on it", async () => {
    const { ctx } = context();
    expect(await handlerOf(active)(ctx, { tokenHash: "machine" })).toBeNull();

    await handlerOf(holdFromAgentInternal)(ctx, { ...turn, llmTokenHash: "machine" });
    expect(await handlerOf(active)(ctx, { tokenHash: "machine" })).toEqual({ authorId: "owner" });
    expect(await handlerOf(active)(ctx, { tokenHash: "another-machine" })).toBeNull();

    await handlerOf(releaseFromAgentInternal)(ctx, turn);
    expect(await handlerOf(active)(ctx, { tokenHash: "machine" })).toBeNull();
  });

  it("lets a lease lapse five minutes after its last renewal", async () => {
    const { ctx, rows } = context();
    await handlerOf(holdFromAgentInternal)(ctx, { ...turn, llmTokenHash: "machine" });

    vi.advanceTimersByTime(4 * MINUTE);
    await handlerOf(holdFromAgentInternal)(ctx, { ...turn, llmTokenHash: "machine" });
    vi.advanceTimersByTime(4 * MINUTE);
    expect(await handlerOf(active)(ctx, { tokenHash: "machine" })).toEqual({ authorId: "owner" });
    expect(rows("llmLeases")).toHaveLength(1);

    vi.advanceTimersByTime(2 * MINUTE);
    expect(await handlerOf(active)(ctx, { tokenHash: "machine" })).toBeNull();
  });

  it("renews a lease without its token, and does not bring a released lease back when a renewal lands late", async () => {
    const { ctx, rows } = context();
    await handlerOf(holdFromAgentInternal)(ctx, { ...turn, llmTokenHash: "machine" });
    vi.advanceTimersByTime(4 * MINUTE);
    await handlerOf(holdFromAgentInternal)(ctx, turn);
    vi.advanceTimersByTime(4 * MINUTE);
    expect(await handlerOf(active)(ctx, { tokenHash: "machine" })).toEqual({ authorId: "owner" });
    await handlerOf(releaseFromAgentInternal)(ctx, turn);

    await handlerOf(holdFromAgentInternal)(ctx, turn);
    await handlerOf(hold)(ctx, { threadId: "thread-1", holder: "review:abc" });

    expect(rows("llmLeases")).toEqual([]);
  });

  it("refuses a lease without the turn's grant or for a thread the caller does not own", async () => {
    const { ctx, rows } = context();

    await expect(handlerOf(holdFromAgentInternal)(ctx, { ...turn, tokenHash: "forged", llmTokenHash: "machine" })).rejects.toThrow();
    await expect(handlerOf(hold)(ctx, { threadId: "thread-2", holder: "review:abc", tokenHash: "machine" })).rejects.toThrow("UNAUTHORIZED");
    await expect(handlerOf(release)(ctx, { threadId: "thread-2", holder: "review:abc" })).rejects.toThrow("UNAUTHORIZED");

    expect(rows("llmLeases")).toEqual([]);
  });

  it("keeps a turn's lease when a review on the same token finishes, and totals each holder's usage", async () => {
    const { ctx } = context();
    await handlerOf(holdFromAgentInternal)(ctx, { ...turn, llmTokenHash: "machine" });
    await handlerOf(recordUsage)(ctx, { tokenHash: "machine", inputTokens: 100, outputTokens: 10 });
    await handlerOf(hold)(ctx, { threadId: "thread-1", holder: "review:abc", tokenHash: "machine" });
    await handlerOf(recordUsage)(ctx, { tokenHash: "machine", inputTokens: 50, outputTokens: 5 });

    expect(await handlerOf(release)(ctx, { threadId: "thread-1", holder: "review:abc" }))
      .toEqual({ requests: 1, inputTokens: 50, outputTokens: 5 });
    expect(await handlerOf(active)(ctx, { tokenHash: "machine" })).toEqual({ authorId: "owner" });
    expect(await handlerOf(releaseFromAgentInternal)(ctx, turn)).toEqual({ requests: 2, inputTokens: 150, outputTokens: 15 });
  });

  it("records no usage on a lapsed lease and reports none for a lease that was never held", async () => {
    const { ctx, rows } = context();
    await handlerOf(holdFromAgentInternal)(ctx, { ...turn, llmTokenHash: "machine" });
    vi.advanceTimersByTime(6 * MINUTE);

    await handlerOf(recordUsage)(ctx, { tokenHash: "machine", inputTokens: 100, outputTokens: 10 });

    expect(rows("llmLeases")[0]).toMatchObject({ requests: 0, inputTokens: 0 });
    expect(await handlerOf(release)(ctx, { threadId: "thread-1", holder: "never" })).toEqual({ requests: 0, inputTokens: 0, outputTokens: 0 });
  });

  it("sweeps lapsed leases and leaves live ones", async () => {
    const { ctx, rows } = context();
    await handlerOf(hold)(ctx, { threadId: "thread-1", holder: "text:1", tokenHash: "machine" });
    vi.advanceTimersByTime(6 * MINUTE);
    await handlerOf(holdFromAgentInternal)(ctx, { ...turn, llmTokenHash: "machine" });

    await handlerOf(deleteExpiredInternal)(ctx, {});

    expect(rows("llmLeases").map((lease) => lease.holder)).toEqual(["assistant-1"]);
  });
});
