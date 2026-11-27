// Assistant messages too large for Convex keep their parts in an R2 blob.
// Web and mobile fetch them through messages.hydrateAssistantParts and cache
// the result under assistantBlobKey.
import { Schema } from "effect";

/** Where a stored message's parts blob lives; size and hash change whenever it is rewritten. */
export const AssistantBlob = Schema.Struct({
  partsR2Key: Schema.String,
  partsBlobSizeBytes: Schema.optional(Schema.Number),
  partsBlobSha256: Schema.optional(Schema.String),
});

export type AssistantBlob = typeof AssistantBlob.Type;

/** One message's blob in a hydrateAssistantParts request. */
export const AssistantBlobRequest = Schema.Struct({
  messageId: Schema.String,
  ...AssistantBlob.fields,
});

export type AssistantBlobRequest = typeof AssistantBlobRequest.Type;

type StoredMessage = {
  role: string;
  messageId: string;
  partsR2Key?: string;
  partsBlobSizeBytes?: number;
  partsBlobSha256?: string;
};

/** Cache key for a stored parts blob; changes whenever the blob is rewritten. */
export function assistantBlobKey(blob: AssistantBlob): string {
  return JSON.stringify([blob.partsR2Key, blob.partsBlobSizeBytes ?? null, blob.partsBlobSha256 ?? null]);
}

/** The hydrateAssistantParts request for a message, or null when its parts are inline. */
export function assistantBlobRequest(message: StoredMessage): AssistantBlobRequest | null {
  if (message.role !== "assistant" || !message.partsR2Key) return null;
  return {
    messageId: message.messageId,
    partsR2Key: message.partsR2Key,
    partsBlobSizeBytes: message.partsBlobSizeBytes,
    partsBlobSha256: message.partsBlobSha256,
  };
}

/** Blob requests for the messages whose parts are not in `hydrated` yet. */
export function missingAssistantBlobs(
  messages: readonly StoredMessage[],
  hydrated: Readonly<Record<string, unknown>>,
): AssistantBlobRequest[] {
  return messages.flatMap((message) => {
    const blob = assistantBlobRequest(message);
    return blob && hydrated[assistantBlobKey(blob)] === undefined ? [blob] : [];
  });
}
