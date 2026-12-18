import { promptFilePart } from "@autopr/shared/prompt-file-part";
import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { filePartKey, messageParts } from "./messages";

function signedR2Url(key: string, date: string, signature: string) {
  return `https://bucket.account.r2.cloudflarestorage.com/${key}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=${date}&X-Amz-Expires=3600&X-Amz-Signature=${signature}`;
}

describe("messageParts", () => {
  it("preserves r2Key on uploaded file parts across presigned URL refreshes", () => {
    const r2Key = "uploads/user-1/photo.jpg";
    const first = messageParts([
      promptFilePart({
        filename: "photo.jpg",
        mediaType: "image/jpeg",
        url: signedR2Url(r2Key, "20261218T000000Z", "sig-0"),
        r2Key,
      }),
    ]);
    const refreshed = messageParts([
      promptFilePart({
        filename: "photo.jpg",
        mediaType: "image/jpeg",
        url: signedR2Url(r2Key, "20261218T000005Z", "sig-1"),
        r2Key,
      }),
    ]);

    expect(first).toEqual([
      {
        kind: "file",
        url: signedR2Url(r2Key, "20261218T000000Z", "sig-0"),
        mediaType: "image/jpeg",
        filename: "photo.jpg",
        r2Key,
      },
    ]);
    expect(refreshed[0]).toEqual({
      kind: "file",
      url: signedR2Url(r2Key, "20261218T000005Z", "sig-1"),
      mediaType: "image/jpeg",
      filename: "photo.jpg",
      r2Key,
    });
    if (first[0]?.kind !== "file" || refreshed[0]?.kind !== "file") {
      throw new Error("Expected file message parts");
    }
    expect(filePartKey(first[0])).toBe(filePartKey(refreshed[0]));
  });

  it("omits r2Key when a file part has no autopr R2 metadata", () => {
    const parts: UIMessage["parts"] = [
      {
        type: "file",
        url: "https://assets.example.com/photo.png",
        mediaType: "image/png",
        filename: "photo.png",
      },
      {
        type: "file",
        url: "https://assets.example.com/empty.png",
        mediaType: "image/png",
        providerMetadata: { autopr: { r2Key: "" } },
      },
    ];

    const views = messageParts(parts);

    expect(views).toEqual([
      {
        kind: "file",
        url: "https://assets.example.com/photo.png",
        mediaType: "image/png",
        filename: "photo.png",
        r2Key: undefined,
      },
      {
        kind: "file",
        url: "https://assets.example.com/empty.png",
        mediaType: "image/png",
        filename: undefined,
        r2Key: undefined,
      },
    ]);
  });
});

describe("filePartKey", () => {
  it("falls back to url when r2Key is absent", () => {
    expect(
      filePartKey({
        url: "https://assets.example.com/a.png",
        filename: "a.png",
      }),
    ).toBe("https://assets.example.com/a.png:a.png");
    expect(
      filePartKey({
        url: "https://assets.example.com/a.png",
        filename: "a.png",
        r2Key: "uploads/u1/a.png",
      }),
    ).toBe("uploads/u1/a.png:a.png");
  });
});
