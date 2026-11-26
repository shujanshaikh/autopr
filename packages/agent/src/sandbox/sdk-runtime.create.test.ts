import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createSdkSandboxRuntime } from "./sdk-runtime";

// The real provider factories, unmocked: each create must reach the provider's
// API instead of being refused by the SDK for an option the provider lacks.
describe("createSdkSandboxRuntime", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends a Boat create request without options Boat rejects", async () => {
    vi.stubEnv("BOAT_API_KEY", "test-key");
    // Nothing listens on port 9, so the request fails only after the SDK accepts the options.
    vi.stubEnv("BOAT_API_BASE", "http://127.0.0.1:9/api/v1");

    const error = await createSdkSandboxRuntime("boat", { labels: { "autopr-project-id": "project" } })
      .then(() => undefined, (cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toMatchObject({ code: "unsupported" });
  });
});
