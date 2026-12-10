export type AssistantBlob = {
  readonly partsR2Key: string;
  readonly partsBlobSizeBytes?: number | undefined;
  readonly partsBlobSha256?: string | undefined;
};

export type AssistantBlobRequest = AssistantBlob & { readonly messageId: string };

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
