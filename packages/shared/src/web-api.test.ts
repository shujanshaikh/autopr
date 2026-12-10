import { describe, expect, it } from "vite-plus/test";

import { responseErrorMessage } from "./web-api";

describe("responseErrorMessage", () => {
  it("reads the error shapes the API returns", () => {
    expect(responseErrorMessage({ error: "Not found" })).toBe("Not found");
    expect(responseErrorMessage({ error: { message: "Bad key" } })).toBe("Bad key");
    expect(responseErrorMessage({ message: "Try again" })).toBe("Try again");
    expect(responseErrorMessage({ error: "", message: "Fallback" })).toBe("Fallback");
  });

  it("returns nothing for bodies without a message", () => {
    expect(responseErrorMessage(undefined)).toBeUndefined();
    expect(responseErrorMessage("Not found")).toBeUndefined();
    expect(responseErrorMessage({ error: { message: "" } })).toBeUndefined();
    expect(responseErrorMessage([{ error: "x" }])).toBeUndefined();
  });
});
