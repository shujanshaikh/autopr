import { assistantPieces, settledPartsCount } from "@autopr/shared/assistant-pieces";
import { isMachineToolOutput } from "@autopr/shared/deferred-tool-content";
import { isToolUIPart } from "@autopr/shared/ui-message-parts";
import type { UIMessage } from "ai";
import { getConvexSize } from "convex/values";

import type { Doc } from "../_generated/dataModel";
import { safeObjectKeySegment } from "./r2";

type Parts = UIMessage["parts"];
type PieceOwner = Pick<Doc<"messages">, "role" | "authorId" | "threadId" | "messageId" | "partsPieces" | "partsOpenPiece" | "partsOwner">;

export const ASSISTANT_PARTS_INLINE_MAX_BYTES = 32 * 1024;
export const ASSISTANT_PIECE_MIN_BYTES = 8 * 1024;
export const MAX_TOOL_INDEX_BYTES = 32 * 1024;
const MAX_CONVEX_ARRAY_LENGTH = 8192;

export const fitsToolIndex = (hashes: Array<number[] | null>) =>
  hashes.length <= MAX_CONVEX_ARRAY_LENGTH && getConvexSize(hashes) <= MAX_TOOL_INDEX_BYTES;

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

export function toolCallHash(id: string) {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  }
  return hash >>> 0;
}

function pieceToolCallHashes(parts: Parts) {
  const hashes: number[] = [];
  for (const part of parts) {
    if (typeof part?.type !== "string") return undefined;
    if (!isToolUIPart(part) || part.state !== "output-available" || !isMachineToolOutput(part.output)) continue;
    if (typeof part.toolCallId === "string") hashes.push(toolCallHash(part.toolCallId));
  }
  return getConvexSize(hashes) <= MAX_TOOL_INDEX_BYTES ? hashes : undefined;
}

export type AssistantSavePlan = {
  flushed: number;
  piece?: Uint8Array;
  pieceToolCallHashes?: number[];
  open?: Uint8Array;
  openToolCallHashes?: number[];
  inline: Parts;
};

export function planAssistantSave(parts: Parts, extending: boolean): AssistantSavePlan {
  const settled = settledPartsCount(parts);
  const finished = parts.slice(0, settled);
  const settledBytes = settled > 0 ? encode(finished) : undefined;
  const flush = settledBytes !== undefined && (extending
    ? settledBytes.byteLength >= ASSISTANT_PIECE_MIN_BYTES
    : encode(parts).byteLength > ASSISTANT_PARTS_INLINE_MAX_BYTES);
  const flushed = flush ? settled : 0;
  const rest = parts.slice(flushed);
  const restBytes = encode(rest);
  const open = restBytes.byteLength > ASSISTANT_PARTS_INLINE_MAX_BYTES;
  return {
    flushed,
    ...(flush ? { piece: settledBytes, pieceToolCallHashes: pieceToolCallHashes(finished) } : {}),
    ...(open ? { open: restBytes, openToolCallHashes: pieceToolCallHashes(rest) } : {}),
    inline: open ? [] : rest,
  };
}
