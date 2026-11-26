import { describe, expect, it } from "vite-plus/test";

import { createAgentPersistenceGrant } from "./agent-persistence";

describe("agent persistence grants", () => {
  it("issues a fresh high-entropy token for every run", async () => {
    const first = await createAgentPersistenceGrant();
    const second = await createAgentPersistenceGrant();

    expect(first.token).toHaveLength(48);
    expect(second.token).not.toBe(first.token);
    expect(second.tokenHash).not.toBe(first.tokenHash);
  });
});
