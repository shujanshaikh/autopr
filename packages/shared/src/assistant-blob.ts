import { Schema } from "effect";

export const AssistantBlob = Schema.Struct({
  partsR2Key: Schema.String,
  partsBlobSizeBytes: Schema.optional(Schema.Number),
  partsBlobSha256: Schema.optional(Schema.String),
});

export type AssistantBlob = typeof AssistantBlob.Type;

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

export function assistantBlobKey(blob: AssistantBlob): string {
  return JSON.stringify([blob.partsR2Key, blob.partsBlobSizeBytes ?? null, blob.partsBlobSha256 ?? null]);
}

export function assistantBlobRequest(message: StoredMessage): AssistantBlobRequest | null {
  if (message.role !== "assistant" || !message.partsR2Key) return null;
  return {
    messageId: message.messageId,
    partsR2Key: message.partsR2Key,
    partsBlobSizeBytes: message.partsBlobSizeBytes,
    partsBlobSha256: message.partsBlobSha256,
  };
}

export function missingAssistantBlobs(
  messages: readonly StoredMessage[],
  hydrated: Readonly<Record<string, unknown>>,
): AssistantBlobRequest[] {
  return messages.flatMap((message) => {
    const blob = assistantBlobRequest(message);
    return blob && hydrated[assistantBlobKey(blob)] === undefined ? [blob] : [];
  });
}
