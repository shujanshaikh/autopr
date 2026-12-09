import { assistantPieces, settledPartsCount } from "@autopr/shared/assistant-pieces";
import type { UIMessage } from "ai";

import type { Doc } from "../_generated/dataModel";
import { safeObjectKeySegment } from "./r2";

type Parts = UIMessage["parts"];
type PieceOwner = Pick<Doc<"messages">, "role" | "authorId" | "threadId" | "messageId" | "partsPieces" | "partsOpenPiece" | "partsR2Key" | "partsBlobSha256">;

export const ASSISTANT_PARTS_INLINE_MAX_BYTES = 32 * 1024;
export const ASSISTANT_PIECE_MIN_BYTES = 8 * 1024;

export function assistantPieceObjectKey(message: PieceOwner, piece: string) {
  return message.partsR2Key ?? [
    "assistant-message-parts",
    safeObjectKeySegment(message.authorId),
    safeObjectKeySegment(message.threadId),
    safeObjectKeySegment(message.messageId),
    `${piece}.json`,
  ].join("/");
}

export function assistantPieceSha256(message: PieceOwner, piece: string) {
  return message.partsR2Key ? message.partsBlobSha256 : piece;
}

export const assistantPieceObjectKeys = (message: PieceOwner) =>
  assistantPieces(message).map((piece) => assistantPieceObjectKey(message, piece));

export const extendablePieces = (message: PieceOwner): string[] | undefined =>
  message.partsR2Key ? undefined : message.partsPieces ?? [];

export const samePieces = (left: readonly string[] | undefined, right: readonly string[]) =>
  left !== undefined && left.length === right.length && left.every((piece, index) => piece === right[index]);

const encode = (parts: Parts) => new TextEncoder().encode(JSON.stringify(parts));

export type AssistantSavePlan = {
  flushed: number;
  piece?: Uint8Array;
  open?: Uint8Array;
  inline: Parts;
};

export function planAssistantSave(parts: Parts, extending: boolean): AssistantSavePlan {
  const settled = settledPartsCount(parts);
  const settledBytes = settled > 0 ? encode(parts.slice(0, settled)) : undefined;
  const flush = settledBytes !== undefined && (extending
    ? settledBytes.byteLength >= ASSISTANT_PIECE_MIN_BYTES
    : encode(parts).byteLength > ASSISTANT_PARTS_INLINE_MAX_BYTES);
  const flushed = flush ? settled : 0;
  const rest = parts.slice(flushed);
  const restBytes = encode(rest);
  const open = restBytes.byteLength > ASSISTANT_PARTS_INLINE_MAX_BYTES;
  return {
    flushed,
    ...(flush ? { piece: settledBytes } : {}),
    ...(open ? { open: restBytes } : {}),
    inline: open ? [] : rest,
  };
}
