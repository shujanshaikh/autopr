import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { describe, expect } from "vite-plus/test";

import type { Doc } from "./_generated/dataModel";
import { sha256Hex } from "./lib/agentPersistence";
import { assistantPieceObjectKey, toolCallHash } from "./lib/assistantPieces";
import { fakeHttpClient } from "./lib/effect.test-helper";
import { R2Storage } from "./lib/r2";
import { readMessageToolContent } from "./messages";

const assistant = { threadId: "thread-1", projectId: "project-1", authorId: "owner", messageId: "a1", role: "assistant", createdAt: 1, updatedAt: 1 };

describe("readMessageToolContent", () => {
  const toolPart = (toolCallId: string, text: string) =>
    ({ type: "tool-bash", toolCallId, state: "output-available", input: { command: "pnpm test" }, output: { ok: true, text } });

  const makePiece = (parts: unknown[]) => Effect.gen(function* () {
    const bytes = new TextEncoder().encode(JSON.stringify(parts));
    const hash = yield* sha256Hex(bytes);
    return { hash, bytes };
  });

  const storageLayers = (blobs: ReadonlyMap<string, Uint8Array>, fetched: string[]) => Layer.mergeAll(
    Layer.succeed(R2Storage, R2Storage.of({
      url: (key) => Effect.succeed(`https://r2.test/${key}`),
      store: () => Effect.void,
      delete: () => Effect.void,
    })),
    fakeHttpClient((url) => {
      const key = url.pathname.slice(1);
      fetched.push(key);
      const body = blobs.get(key);
      return body
        ? new Response(new Uint8Array(body), { status: 200 })
        : new Response("not found", { status: 404 });
    }),
  );

  it.effect("loads inline tool output without fetching R2 pieces when piece is omitted", () => Effect.gen(function* () {
    const fetched: string[] = [];
    const doc = {
      ...assistant,
      parts: [toolPart("call-inline", "inline output")],
      partsPieces: ["piece-old"],
    } as unknown as Doc<"messages">;

    const result = yield* readMessageToolContent(doc, "call-inline").pipe(
      Effect.provide(storageLayers(new Map(), fetched)),
    );

    expect(result).toBe("inline output");
    expect(fetched).toEqual([]);
  }));

  it.effect("reads only matching pieces for live outputs and none for a pending call", () => Effect.gen(function* () {
    const fetched: string[] = [];
    const first = yield* makePiece([toolPart("old", "first"), toolPart("repeat", "earlier")]);
    const open = yield* makePiece([toolPart("repeat", "latest")]);
    const doc = {
      ...assistant,
      parts: [],
      partsPieces: [first.hash, "unrelated"],
      partsOpenPiece: open.hash,
      partsToolCallHashes: [[toolCallHash("old"), toolCallHash("repeat")], [], [toolCallHash("repeat")]],
    } as unknown as Doc<"messages">;
    const firstKey = assistantPieceObjectKey(doc, first.hash);
    const openKey = assistantPieceObjectKey(doc, open.hash);
    const blobs = new Map([[firstKey, first.bytes], [openKey, open.bytes]]);
    const layers = storageLayers(blobs, fetched);
    const read = (id: string, piece?: string) => readMessageToolContent(doc, id, piece).pipe(Effect.provide(layers));

    expect(yield* read("pending")).toBeNull();
    expect(fetched).toEqual([]);
    expect(yield* read("old")).toBe("first");
    expect(fetched.splice(0)).toEqual([firstKey]);
    expect(yield* read("repeat", first.hash)).toBe("earlier");
    expect(fetched.splice(0)).toEqual([firstKey]);
    expect(yield* read("repeat", "stale")).toBe("latest");
    expect(fetched.splice(0)).toEqual([openKey]);

    doc.partsToolCallHashes = [null, [], [toolCallHash("old"), toolCallHash("repeat")]];
    expect(yield* read("old")).toBe("first");
    expect(fetched.splice(0)).toEqual([openKey, firstKey]);

    blobs.delete(openKey);
    expect(yield* read("repeat")).toBe("earlier");
    expect(fetched).toEqual([openKey, firstKey]);
  }));

  it.effect("searches R2 pieces newest-first when piece is omitted, skips rotated missing blobs, and returns null if unsaved", () => Effect.gen(function* () {
    const fetched: string[] = [];
    const first = yield* makePiece([toolPart("call-1", "first output")]);
    const second = yield* makePiece([toolPart("call-2", "second output")]);
    const doc = {
      ...assistant,
      parts: [],
      partsPieces: [first.hash, second.hash],
      partsOpenPiece: "rotated-open-piece",
    } as unknown as Doc<"messages">;
    const blobs = new Map<string, Uint8Array>([
      [assistantPieceObjectKey(doc, first.hash), first.bytes],
      [assistantPieceObjectKey(doc, second.hash), second.bytes],
    ]);
    const layers = storageLayers(blobs, fetched);

    expect(yield* readMessageToolContent(doc, "call-2").pipe(Effect.provide(layers))).toBe("second output");
    expect(fetched).toEqual([
      assistantPieceObjectKey(doc, "rotated-open-piece"),
      assistantPieceObjectKey(doc, second.hash),
    ]);

    fetched.length = 0;
    expect(yield* readMessageToolContent(doc, "call-1", first.hash).pipe(Effect.provide(layers))).toBe("first output");
    expect(fetched).toEqual([assistantPieceObjectKey(doc, first.hash)]);

    fetched.length = 0;
    expect(yield* readMessageToolContent(doc, "call-1", "stale-open-piece").pipe(Effect.provide(layers))).toBe("first output");

    expect(yield* readMessageToolContent(doc, "call-unsaved").pipe(Effect.provide(layers))).toBeNull();
  }));
});
