import { describe, expect, it } from "vite-plus/test";

import { threadSandboxCacheKey } from "./trigger-agent-contract";

describe("thread sandbox cache keys", () => {
  it("gives each thread of a project its own sandbox session", () => {
    expect(threadSandboxCacheKey("project-cache", "thread-2")).not.toBe(
      threadSandboxCacheKey("project-cache", "thread-1"),
    );
  });
});
