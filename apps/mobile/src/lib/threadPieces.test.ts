import type { AssistantPieceRequest } from "@autopr/shared/assistant-pieces";
import { promptFilePart } from "@autopr/shared/prompt-file-part";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vite-plus/test";

import { threadPieceQueries } from "./threadPieces";

const piece = (piece: string) => ({ messageId: "reply", piece });
const load = (client: QueryClient, queries: ReturnType<typeof threadPieceQueries>) =>
  Promise.all(queries.map((query) => client.fetchQuery(query)));

describe("mobile thread hydration", () => {
  it("batches the initial pieces and shares pending and completed work with the changes screen", async () => {
    const client = new QueryClient();
    const hydrate = vi.fn(async ({ pieces }: { pieces: AssistantPieceRequest[] }) =>
      pieces.map((request) => ({ ...request, parts: [] })));
    const queries = (threadId: string, ...ids: string[]) => threadPieceQueries(threadId, ids.map(piece), hydrate);
    const first = load(client, queries("thread", "a", "b"));
    const update = load(client, queries("thread", "a", "b", "c"));
    expect((await update).map((result) => result.piece)).toEqual(["a", "b", "c"]);
    await first;
    await load(client, queries("thread", "a", "b", "c"));
    await load(client, queries("another", "a"));

    expect(hydrate.mock.calls.map(([args]) => args)).toEqual([
      { threadId: "thread", pieces: [piece("a"), piece("b")], deferToolContent: true },
      { threadId: "thread", pieces: [piece("c")], deferToolContent: true },
      { threadId: "another", pieces: [piece("a")], deferToolContent: true },
    ]);
  });

  it("retries failed batches without poisoning the cached pieces", async () => {
    const client = new QueryClient();
    const hydrate = vi.fn(async ({ pieces }: { pieces: AssistantPieceRequest[] }) =>
      pieces.map((request) => ({ ...request, parts: [] })));
    const queries = threadPieceQueries("thread", [piece("a"), piece("b")], hydrate);
    await load(client, queries.slice(0, 1));
    hydrate.mockRejectedValueOnce(new Error("Offline"));
    await expect(load(client, queries)).rejects.toThrow("Offline");
    await load(client, queries);
    expect(hydrate.mock.calls.map(([args]) => args.pieces)).toEqual([[piece("a")], [piece("b")], [piece("b")]]);
  });

  it("requests fresh signed URLs and retries unavailable pieces on revisit", async () => {
    const client = new QueryClient();
    const file = promptFilePart({ filename: "x.png", mediaType: "image/png", url: "https://example.com/x", r2Key: "x" });
    const hydrate = vi.fn(async ({ pieces }: { pieces: AssistantPieceRequest[] }) =>
      pieces.map((request) => ({
        ...request,
        parts: request.piece === "file" ? [file] : [],
        unavailable: request.piece === "missing",
      })));
    const queries = threadPieceQueries("thread", ["file", "missing", "ready"].map(piece), hydrate);
    await load(client, queries);
    await load(client, queries);
    expect(hydrate.mock.calls[1]?.[0].pieces).toEqual([piece("file"), piece("missing")]);
  });
});
