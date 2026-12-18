import type { api } from "@autopr/backend/convex/_generated/api";
import { pieceCacheKey, type AssistantPieceRequest } from "@autopr/shared/assistant-pieces";
import { r2KeyOf } from "@autopr/shared/prompt-file-part";
import { queryOptions, type UseQueryResult } from "@tanstack/react-query";
import type { UIMessage } from "ai";
import type { ReactAction } from "convex/react";
import type { FunctionReturnType } from "convex/server";

type Hydrate = typeof api.messages.hydrateAssistantParts;
type Piece = FunctionReturnType<Hydrate>[number];

export function threadPieceQueries(threadId: string, requests: AssistantPieceRequest[], hydrate: ReactAction<Hydrate>) {
  let pending: { pieces: AssistantPieceRequest[]; results: Promise<Piece[]> } | undefined;

  const load = async (request: AssistantPieceRequest) => {
    if (!pending) {
      const pieces: AssistantPieceRequest[] = [];
      const results = Promise.resolve().then(() => {
        pending = undefined;
        return hydrate({ threadId, pieces, deferToolContent: true });
      });
      pending = { pieces, results };
    }
    const index = pending.pieces.push(request) - 1;
    const result = (await pending.results)[index];
    if (!result || pieceCacheKey(result) !== pieceCacheKey(request)) throw new Error("Messages could not be loaded.");
    return result;
  };

  const unique = new Map(requests.map((request) => [pieceCacheKey(request), request]));
  return Array.from(unique.values(), (request) => queryOptions({
    queryKey: ["assistant-piece", threadId, request.messageId, request.piece],
    queryFn: () => load(request),
    notifyOnChangeProps: ["data", "error"],
    staleTime: ({ state: { data } }) =>
      data?.unavailable || data?.parts.some((part) => r2KeyOf(part) !== null) ? 0 : Infinity,
  }));
}

export function combineThreadPieces(results: UseQueryResult<Piece>[]) {
  const hydrated: Record<string, UIMessage["parts"]> = {};
  let hydrationError: string | null = null;
  for (const { data, error } of results) {
    if (data) hydrated[pieceCacheKey(data)] = data.parts;
    if (error) hydrationError ??= error.message;
  }
  return { hydrated, hydrationError };
}
