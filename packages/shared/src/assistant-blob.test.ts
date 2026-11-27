import { describe, expect, it } from "vite-plus/test";

import { assistantBlobKey, missingAssistantBlobs } from "./assistant-blob";

describe("missingAssistantBlobs", () => {
  const stored = { role: "assistant", messageId: "m1", partsR2Key: "k1", partsBlobSizeBytes: 10 };

  it("requests only assistant blobs that are not cached", () => {
    const messages = [stored, { role: "user", messageId: "m2", partsR2Key: "k2" }, { role: "assistant", messageId: "m3" }];

    expect(missingAssistantBlobs(messages, {})).toEqual([
      { messageId: "m1", partsR2Key: "k1", partsBlobSizeBytes: 10, partsBlobSha256: undefined },
    ]);
    expect(missingAssistantBlobs(messages, { [assistantBlobKey(stored)]: [] })).toEqual([]);
  });

  it("refetches when the blob is rewritten", () => {
    const cache = { [assistantBlobKey(stored)]: [] };
    expect(missingAssistantBlobs([{ ...stored, partsBlobSizeBytes: 20 }], cache)).toHaveLength(1);
  });
});
