import { describe, expect, it } from "vite-plus/test";

import {
  failRemoteImageState,
  initialRemoteImageState,
  remoteImageIdentity,
  remoteImageSource,
  resolveRemoteImageState,
} from "./remoteImage";

function signedUrl(key: string, saveIndex: number) {
  const seconds = String(saveIndex * 5).padStart(2, "0");
  return `https://bucket.account.r2.cloudflarestorage.com/${key}?X-Amz-Date=20261218T0000${seconds}Z&X-Amz-Signature=sig-${saveIndex}`;
}

describe("remoteImageSource", () => {
  it("passes cacheKey to expo-image when provided and omits it otherwise", () => {
    const url = signedUrl("uploads/u1/photo-1.jpg", 0);
    expect(remoteImageSource(url, "uploads/u1/photo-1.jpg")).toEqual({
      uri: url,
      cacheKey: "uploads/u1/photo-1.jpg",
    });
    expect(remoteImageSource(url)).toEqual({ uri: url });
  });
});

describe("remoteImageIdentity", () => {
  it("stays stable across signed URL refreshes when cacheKey is set", () => {
    const key = "uploads/u1/photo-1.jpg";
    expect(remoteImageIdentity(signedUrl(key, 0), key)).toBe(key);
    expect(remoteImageIdentity(signedUrl(key, 15), key)).toBe(key);
    expect(remoteImageIdentity(signedUrl(key, 0))).toBe(signedUrl(key, 0));
  });
});

describe("resolveRemoteImageState", () => {
  it("keeps the pinned URL stable across 15 presigned URL refreshes for the same r2Key", () => {
    const key = "uploads/u1/photo-1.jpg";
    const initialUrl = signedUrl(key, 0);
    const initial = initialRemoteImageState(initialUrl, key);

    let current = initial;
    for (let save = 1; save <= 15; save += 1) {
      current = resolveRemoteImageState(current, signedUrl(key, save), key);
      expect(current).toBe(initial);
      expect(current.activeUrl).toBe(initialUrl);
    }
  });

  it("rotates to the latest presigned URL immediately when the pinned URL errors", () => {
    const key = "uploads/u1/photo-1.jpg";
    const url0 = signedUrl(key, 0);
    const url1 = signedUrl(key, 1);
    const pinned = resolveRemoteImageState(initialRemoteImageState(url0, key), url1, key);

    const retried = failRemoteImageState(pinned, url1, key);
    expect(retried).toEqual({
      cacheKey: key,
      activeUrl: url1,
      failedUrl: null,
    });
  });

  it("records a failure on the current URL and retries as soon as a fresh signed URL arrives", () => {
    const key = "uploads/u1/photo-1.jpg";
    const url0 = signedUrl(key, 0);
    const url1 = signedUrl(key, 1);
    const failed = failRemoteImageState(initialRemoteImageState(url0, key), url0, key);

    expect(failed).toEqual({
      cacheKey: key,
      activeUrl: url0,
      failedUrl: url0,
    });
    expect(resolveRemoteImageState(failed, url0, key)).toBe(failed);

    const recovered = resolveRemoteImageState(failed, url1, key);
    expect(recovered).toEqual({
      cacheKey: key,
      activeUrl: url1,
      failedUrl: null,
    });
  });

  it("resets when cacheKey changes or when unkeyed url changes", () => {
    const first = initialRemoteImageState(signedUrl("uploads/u1/a.jpg", 0), "uploads/u1/a.jpg");
    const switchedKey = resolveRemoteImageState(first, signedUrl("uploads/u1/b.jpg", 0), "uploads/u1/b.jpg");
    expect(switchedKey).toEqual({
      cacheKey: "uploads/u1/b.jpg",
      activeUrl: signedUrl("uploads/u1/b.jpg", 0),
      failedUrl: null,
    });

    const unkeyed = initialRemoteImageState("https://assets.example.com/a.png");
    expect(resolveRemoteImageState(unkeyed, "https://assets.example.com/a.png")).toBe(unkeyed);
    expect(resolveRemoteImageState(unkeyed, "https://assets.example.com/b.png")).toEqual({
      cacheKey: undefined,
      activeUrl: "https://assets.example.com/b.png",
      failedUrl: null,
    });
  });
});
