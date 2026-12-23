import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { UIMessage } from "ai";

export type StoredMessageRow = Pick<
  Doc<"messages">,
  "messageId" | "role" | "partsPieces" | "partsOpenPiece" | "metadata" | "updatedAt"
> & { parts: UIMessage["parts"] };

export function toUIMessage(row: StoredMessageRow): UIMessage {
  return {
    id: row.messageId,
    role: row.role,
    parts: row.parts,
    metadata: row.metadata,
  };
}
