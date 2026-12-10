import { describe, expect, it } from "vite-plus/test";

import { displayAgentError } from "./agent-run-issue";

describe("displayAgentError", () => {
  it("prefers a provider's nested error message", () => {
    expect(displayAgentError({ error: { message: "Overloaded" } })).toBe("Overloaded");
    expect(displayAgentError(new Error('429 {"error":{"message":"Rate limited"}}'))).toBe("Rate limited");
    expect(displayAgentError(Object.assign(new Error("failed"), { cause: 'body {"error":{"message":"Bad key"}}' }))).toBe("Bad key");
  });

  it("falls back to the error's own message", () => {
    expect(displayAgentError(new Error("boom {not json}"))).toBe("boom {not json}");
    expect(displayAgentError({ error: { message: "" } })).toBe("[object Object]");
    expect(displayAgentError("plain")).toBe("plain");
  });
});
