import { assistantPieces, settledPartsCount } from "@autopr/shared/assistant-pieces";
import type { UIMessage } from "ai";

import type { Doc } from "../_generated/dataModel";
import { safeObjectKeySegment } from "./r2";

type Parts = UIMessage["parts"];
type PieceOwner = Pick<Doc<"messages">, "role" | "authorId" | "threadId" | "messageId" | "partsPieces" | "partsOpenPiece" | "partsOwner">;

export const ASSISTANT_PARTS_INLINE_MAX_BYTES = 32 * 1024;
export const ASSISTANT_PIECE_MIN_BYTES = 8 * 1024;

export const partsOwnerOf = ({ partsOwner, threadId, messageId }: Pick<PieceOwner, "partsOwner" | "threadId" | "messageId">) =>
  partsOwner ?? { threadId, messageId };

export function assistantPieceObjectKey(message: PieceOwner, piece: string) {
  const owner = partsOwnerOf(message);
  return [
    "assistant-message-parts",
    safeObjectKeySegment(message.authorId),
    safeObjectKeySegment(owner.threadId),
    safeObjectKeySegment(owner.messageId),
    `${piece}.json`,
  ].join("/");
}

export const assistantPieceObjectKeys = (message: PieceOwner) =>
  assistantPieces(message).map((piece) => assistantPieceObjectKey(message, piece));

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
