import { describe, expect, it } from "vite-plus/test";

import { promptFilePart, r2KeyOf } from "./prompt-file-part";

describe("r2KeyOf", () => {
  it("reads the R2 key of an uploaded prompt file", () => {
    expect(r2KeyOf(promptFilePart({ filename: "a.png", mediaType: "image/png", url: "https://x/a.png", r2Key: "uploads/a" }))).toBe("uploads/a");
  });

  it("is null for other parts and for files without a key", () => {
    expect(r2KeyOf({ type: "text", text: "hi" })).toBeNull();
    expect(r2KeyOf({ type: "file", mediaType: "image/png", url: "https://x/a.png" })).toBeNull();
    expect(r2KeyOf({ type: "file", mediaType: "image/png", url: "u", providerMetadata: { autopr: { r2Key: 3 } } })).toBeNull();
  });
});
