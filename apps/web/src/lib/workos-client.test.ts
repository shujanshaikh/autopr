import { describe, expect, it } from "vite-plus/test";

import { WorkOSError } from "./workos-client";

describe("a failed WorkOS request", () => {
  it("counts as a refusal only when WorkOS turned the request down", () => {
    const isRefusal = (cause: unknown) => WorkOSError.fromCause(cause).isRefusal;
    expect([400, 401, 403].map((status) => isRefusal({ status }))).toEqual([true, true, true]);
    expect([429, 500, 503].map((status) => isRefusal({ status }))).toEqual([false, false, false]);
    expect(isRefusal(new TypeError("fetch failed"))).toBe(false);
  });
});
