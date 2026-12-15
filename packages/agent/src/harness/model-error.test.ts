import { APICallError } from "ai";
import { Duration } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { modelError, type ModelError } from "./model-error";

const api = (statusCode: number, message: string, responseHeaders: Record<string, string> = {}, responseBody = "") =>
  new APICallError({ message, statusCode, responseHeaders, responseBody, url: "https://provider.test", requestBodyValues: {} });

const kind = (error: ModelError) => error.reason._tag;

describe("modelError", () => {
  it("tells apart what a retry can fix, what a summary can fix, and what nothing here can fix", () => {
    const expected = {
      ModelUnavailable: [
        api(529, "Overloaded"), api(429, "Rate limit reached"), api(500, "Internal"), api(429, "Too many tokens, please wait"),
        api(429, "Rate limit reached for requests. Try again in 20s. Add a payment method at https://platform.openai.com/account/billing to increase it."),
        new TypeError("fetch failed", { cause: new Error("ECONNRESET") }),
        { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
        { type: "response.failed", response: { error: { code: "server_error", message: "The server had an error" } } },
      ],
      ContextOverflow: [
        api(400, "prompt is too long: 213462 tokens > 200000 maximum"),
        api(400, "Your input exceeds the context window of this model."),
        api(400, "Invalid request", {}, '{"error":{"code":"context_length_exceeded"}}'),
        api(413, "Request entity too large"),
      ],
      ModelRejected: [
        api(401, "invalid x-api-key"), api(400, "Your credit balance is too low to access the API."),
        api(429, "You exceeded your current quota, please check your plan and billing details."), new Error("something else"),
      ],
    };
    for (const [tag, errors] of Object.entries(expected)) {
      expect(errors.map((error) => kind(modelError(error)))).toEqual(errors.map(() => tag));
    }
  });

  it("waits as long as the provider asks", () => {
    const wait = (headers: Record<string, string>) => {
      const { reason } = modelError(api(429, "Rate limit", headers), 0);
      return reason._tag === "ModelUnavailable" && reason.retryAfter ? Duration.toMillis(reason.retryAfter) : undefined;
    };
    expect(wait({ "retry-after-ms": "1500" })).toBe(1_500);
    expect(wait({ "retry-after": "7" })).toBe(7_000);
    expect(wait({ "retry-after": new Date(9_000).toUTCString() })).toBe(9_000);
    expect(wait({})).toBeUndefined();
  });
});
