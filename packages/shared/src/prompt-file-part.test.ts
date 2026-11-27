import type { FileUIPart } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { promptFilePart, r2KeyOf, stripAutoprMetadata, withR2Key } from "./prompt-file-part";

const image: FileUIPart = { type: "file", filename: "a.png", mediaType: "image/png", url: "https://r2/a.png" };

describe("prompt file parts", () => {
  it("reads the R2 key back from a prompt file part", () => {
    expect(r2KeyOf(promptFilePart({ filename: "a.png", mediaType: "image/png", url: image.url, r2Key: "uploads/a.png" }))).toBe("uploads/a.png");
  });

  it("reads null from parts without a string R2 key", () => {
    expect(r2KeyOf(image)).toBeNull();
    expect(r2KeyOf({ ...image, providerMetadata: { autopr: { r2Key: 4 } } })).toBeNull();
    expect(r2KeyOf({ type: "text", text: "hi" })).toBeNull();
  });

  it("records the key beside other metadata and strips only Autopr's", () => {
    const part = withR2Key({ ...image, providerMetadata: { openai: { detail: "high" }, autopr: { note: "x" } } }, "k");
    expect(part.providerMetadata).toEqual({ openai: { detail: "high" }, autopr: { note: "x", r2Key: "k" } });
    expect(stripAutoprMetadata(part)).toEqual({ ...image, providerMetadata: { openai: { detail: "high" } } });
    expect(stripAutoprMetadata(withR2Key(image, "k"))).toEqual({ ...image, providerMetadata: undefined });
  });
});
