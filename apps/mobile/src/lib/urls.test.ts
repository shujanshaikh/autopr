import { describe, expect, it, vi } from "vite-plus/test";

import {
  externalUrlForOpen,
  isFirstPartyImageUrl,
  trustedAttachmentImageUrl,
} from "./urls";

vi.mock("../config", () => ({
  mobileConfig: {
    convexUrl: "",
    webUrl: "",
    attachmentOrigin: "",
    trustedFileHosts: ["files.example.com", ".preview.example.com"],
  },
}));

describe("externalUrlForOpen", () => {
  it("rejects other schemes and malformed URLs", () => {
    const rejected = [
      "intent://scan/#Intent;scheme=zxing;package=com.example;end",
      "tel:+15551234567",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "ftp://example.com/file",
      "not a url",
      "",
    ];
    for (const raw of rejected) {
      expect(externalUrlForOpen(raw)).toBeNull();
    }
  });
});

describe("isFirstPartyImageUrl", () => {
  it("allows exact and suffix matches of the configured trusted file hosts", () => {
    expect(isFirstPartyImageUrl("https://files.example.com/image.png")).toBe(true);
    expect(isFirstPartyImageUrl("https://3000-sandbox.preview.example.com/shot.png")).toBe(
      true,
    );
  });

  it("rejects third-party origins", () => {
    expect(isFirstPartyImageUrl("https://tracker.example.com/pixel.png")).toBe(false);
  });

  it("rejects non-https URLs even on trusted hosts", () => {
    expect(
      isFirstPartyImageUrl("http://bucket.account.r2.cloudflarestorage.com/key"),
    ).toBe(false);
  });

  it("rejects lookalike hosts", () => {
    expect(isFirstPartyImageUrl("https://evilr2.cloudflarestorage.com/x.png")).toBe(false);
    expect(isFirstPartyImageUrl("https://r2.cloudflarestorage.com.evil.com/x.png")).toBe(false);
  });
});

describe("trustedAttachmentImageUrl", () => {
  const trustedOrigin = "https://assets.example.com";

  it("accepts HTTPS images from the configured origin", () => {
    const url = "https://assets.example.com/images/photo.png?signature=abc";
    expect(trustedAttachmentImageUrl(url, trustedOrigin)).toBe(url);
  });

  it.each([
    "http://assets.example.com/images/photo.png",
    "https://other.example.com/images/photo.png",
    "https://assets.example.com.evil.test/images/photo.png",
    "http://127.0.0.1/internal.png",
    "file:///private/image.png",
    "data:image/png;base64,AAAA",
    "not a url",
  ])("rejects an untrusted image URL: %s", (url) => {
    expect(trustedAttachmentImageUrl(url, trustedOrigin)).toBeNull();
  });
});
