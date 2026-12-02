import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { describe, expect } from "vite-plus/test";

import { handleMcpMessage, mcpTool } from "./mcp";

const server = { name: "autopr", version: "1.0.0" };
const echo = mcpTool(
  "echo",
  "Echo text.",
  Schema.Struct({ text: Schema.String, times: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))) }),
  ({ text, times }) => text === "boom" ? Effect.fail(new Error("It broke.")) : Effect.succeed(text.repeat(times)),
);

const call = (method: string, params?: unknown) =>
  handleMcpMessage({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }, [echo], server);

describe("handleMcpMessage", () => {
  it.effect("negotiates the client's protocol version and lists tools with JSON schemas", () => Effect.gen(function* () {
    expect(yield* call("initialize", { protocolVersion: "2025-11-25" })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2025-11-25", capabilities: { tools: { listChanged: false } }, serverInfo: server },
    });
    const listed = yield* call("tools/list");
    expect(listed).toMatchObject({ result: { tools: [{ name: "echo", description: "Echo text.", inputSchema: {
      type: "object",
      required: ["text"],
      properties: { text: { type: "string" }, times: { type: "number" } },
    } }] } });
    const empty = mcpTool("empty", "Nothing.", Schema.Struct({}), () => Effect.succeed(""));
    expect(empty.inputSchema).toEqual({ type: "object", properties: {} });
  }));

  it.effect("runs a tool with decoded arguments and reports failures as tool errors", () => Effect.gen(function* () {
    expect(yield* call("tools/call", { name: "echo", arguments: { text: "ab", times: 2 } }))
      .toMatchObject({ result: { content: [{ type: "text", text: "abab" }], isError: false } });
    expect(yield* call("tools/call", { name: "echo", arguments: { text: "boom" } }))
      .toMatchObject({ result: { content: [{ type: "text", text: "It broke." }], isError: true } });
    expect(yield* call("tools/call", { name: "echo", arguments: {} })).toMatchObject({ result: { isError: true } });
  }));

  it.effect("ignores notifications and rejects unknown methods and tools", () => Effect.gen(function* () {
    expect(yield* handleMcpMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, [echo], server)).toBeUndefined();
    expect(yield* call("server/discover")).toMatchObject({ error: { code: -32601 } });
    expect(yield* call("tools/call", { name: "missing" })).toMatchObject({ error: { code: -32602 } });
    expect(yield* handleMcpMessage("nonsense", [echo], server)).toMatchObject({ error: { code: -32600 } });
  }));
});
