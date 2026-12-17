import { describe, expect, it } from "vite-plus/test";

import { attachmentTooLarge, MAX_VIDEO_BYTES, promptFilePart, r2KeyOf } from "./prompt-file-part";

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

describe("video attachments", () => {
  it("refuses videos over 50 MB and leaves images alone", () => {
    expect(attachmentTooLarge({ type: "video/mp4", size: MAX_VIDEO_BYTES })).toBeNull();
    expect(attachmentTooLarge({ type: "video/mp4", size: MAX_VIDEO_BYTES + 1 })).toBe("Videos can be at most 50 MB.");
    expect(attachmentTooLarge({ type: "image/png", size: MAX_VIDEO_BYTES * 2 })).toBeNull();
  });
});
