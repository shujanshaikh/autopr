import { describe, expect, it } from "vite-plus/test";

import { responseErrorMessage } from "./web-api";

describe("responseErrorMessage", () => {
  it("reads every error body shape the web routes return", () => {
    expect(responseErrorMessage({ error: "Thread not found" })).toBe("Thread not found");
    expect(responseErrorMessage({ code: "forbidden", error: "No access" })).toBe("No access");
    expect(responseErrorMessage({ error: { code: "busy", message: "Git is busy" } })).toBe("Git is busy");
    expect(responseErrorMessage({ message: "Bad request" })).toBe("Bad request");
  });

  it("skips empty messages and falls through to the next shape", () => {
    expect(responseErrorMessage({ error: "", message: "Fallback" })).toBe("Fallback");
    expect(responseErrorMessage({ error: { message: "" }, message: "Fallback" })).toBe("Fallback");
  });

  it("returns undefined for bodies without a message", () => {
    expect(responseErrorMessage(null)).toBeUndefined();
    expect(responseErrorMessage("oops")).toBeUndefined();
    expect(responseErrorMessage(["error"])).toBeUndefined();
    expect(responseErrorMessage({ error: "" })).toBeUndefined();
    expect(responseErrorMessage({ error: 5 })).toBeUndefined();
  });
});
