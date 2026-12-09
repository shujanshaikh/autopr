import type { UIMessage } from "ai";

import { hasFinalToolState } from "./assistant-parts";

type Part = UIMessage["parts"][number];

export type StoredAssistantMessage = {
  role: string;
  messageId: string;
  parts: readonly unknown[];
  partsPieces?: readonly string[];
  partsOpenPiece?: string;
  partsR2Key?: string;
  partsBlobSha256?: string;
};

export type AssistantPieceRequest = { messageId: string; piece: string };

export type PieceCache<P> = Readonly<Record<string, P>>;

export function assistantPieces(message: Omit<StoredAssistantMessage, "parts">): string[] {
  if (message.role !== "assistant") return [];
  if (message.partsR2Key) return [message.partsBlobSha256 ?? message.partsR2Key];
  return [...(message.partsPieces ?? []), ...(message.partsOpenPiece ? [message.partsOpenPiece] : [])];
}

export const pieceCacheKey = ({ messageId, piece }: AssistantPieceRequest) => `${messageId}/${piece}`;

export function missingAssistantPieces<P>(
  messages: readonly StoredAssistantMessage[],
  cache: PieceCache<P>,
): AssistantPieceRequest[] {
  return messages.flatMap((message) => assistantPieces(message).flatMap((piece) => {
    const request = { messageId: message.messageId, piece };
    return cache[pieceCacheKey(request)] === undefined ? [request] : [];
  }));
}

export function assembleAssistantParts<P extends readonly unknown[]>(
  message: StoredAssistantMessage & { parts: P },
  cache: PieceCache<P>,
): P | undefined {
  const pieces = assistantPieces(message);
  if (pieces.length === 0) return message.parts;
  const loaded = pieces.map((piece) => cache[pieceCacheKey({ messageId: message.messageId, piece })]);
  if (loaded.some((parts) => parts === undefined)) return undefined;
  return [...loaded.flatMap((parts) => parts!), ...message.parts] as unknown as P;
}

function isSettledPart(part: Part) {
  if (part.type === "text" || part.type === "reasoning") return part.state !== "streaming";
  if (part.type === "dynamic-tool" || part.type.startsWith("tool-")) return hasFinalToolState(part);
  return true;
}

export function settledPartsCount(parts: readonly Part[]): number {
  const unsettled = parts.findIndex((part) => !isSettledPart(part));
  let count = unsettled === -1 ? parts.length : unsettled;
  while (count > 0 && parts[count - 1]!.type === "step-start") count -= 1;
  return count;
}

export type AssistantSaveResult =
  | { status: "saved"; pieces: string[]; flushed: number }
  | { status: "conflict" };
