import { describe, expect, it } from "vite-plus/test";

import { getSafeAbsoluteRedirectUrl, getSafeRedirectUrl } from "./safe-redirect";

describe("getSafeRedirectUrl", () => {
  it.each([
    "javascript:alert(document.domain)",
    "https://evil.example/phish",
    "//evil.example/phish",
    "  //evil.example/phish",
    "/\\evil.example/phish",
    "data:text/html,owned",
    "/\t/evil.example/phish",
    "/\n/evil.example/phish",
  ])("rejects unsafe return targets: %s", (returnTo) => {
    expect(getSafeRedirectUrl(returnTo)).toBe("/dashboard");
  });

  it("allows an origin-relative path", () => {
    expect(getSafeRedirectUrl("/project/123?tab=changes#latest")).toBe(
      "/project/123?tab=changes#latest",
    );
  });
});

describe("getSafeAbsoluteRedirectUrl", () => {
  it.each(["/\t/evil.example/phish", "/\r\n/evil.example/phish", "https://evil.example/phish"])(
    "never leaves the app's origin: %j",
    (returnTo) => {
      expect(getSafeAbsoluteRedirectUrl(returnTo, "https://autopr.app/api/github/authorize")).toBe("https://autopr.app/dashboard");
    },
  );

  it("keeps a same-origin return target", () => {
    expect(getSafeAbsoluteRedirectUrl("/project/1?x=1", "https://autopr.app/api/github/authorize")).toBe("https://autopr.app/project/1?x=1");
  });
});
