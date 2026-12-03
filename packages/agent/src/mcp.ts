import { Cause, Effect, Predicate, Schema } from "effect";

export const MCP_PROTOCOL_VERSION = "2025-06-18";

export interface McpTool<R = never> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly call: (input: unknown) => Effect.Effect<string, unknown, R>;
}

type ToolSchema = Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never };

export function mcpTool<S extends ToolSchema, R>(
  name: string,
  description: string,
  schema: S,
  action: (input: S["Type"]) => Effect.Effect<string, unknown, R>,
): McpTool<R> {
  const document = Schema.toJsonSchemaDocument(schema);
  const root: Record<string, unknown> = Predicate.isObject(document.schema) && document.schema.type === "object"
    ? { ...document.schema }
    : { type: "object", properties: {} };
  return {
    name,
    description,
    inputSchema: { ...root, ...(Object.keys(document.definitions).length > 0 ? { $defs: document.definitions } : {}) },
    call: (input) => Effect.flatMap(Schema.decodeUnknownEffect(schema)(input ?? {}), action),
  };
}

type JsonRpcId = string | number | null;

const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: "2.0", id, result });

function failureText(cause: Cause.Cause<unknown>) {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
}

export const handleMcpMessage = Effect.fnUntraced(function* <R>(
  message: unknown,
  tools: ReadonlyArray<McpTool<R>>,
  server: { readonly name: string; readonly version: string },
) {
  if (!Predicate.isObject(message) || message.jsonrpc !== "2.0" || !Predicate.isString(message.method)) {
    return rpcError(null, -32600, "Invalid JSON-RPC request.");
  }
  const id = message.id;
  if (id === undefined) return undefined;
  if (id !== null && !Predicate.isString(id) && !Predicate.isNumber(id)) return rpcError(null, -32600, "Invalid JSON-RPC id.");
  const params = Predicate.isObject(message.params) ? message.params : {};
  switch (message.method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: Predicate.isString(params.protocolVersion) ? params.protocolVersion : MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: server,
      });
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      });
    case "tools/call": {
      const tool = tools.find((candidate) => candidate.name === params.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(params.name)}`);
      const exit = yield* Effect.exit(tool.call(params.arguments));
      return rpcResult(id, exit._tag === "Success"
        ? { content: [{ type: "text", text: exit.value }], isError: false }
        : { content: [{ type: "text", text: failureText(exit.cause) }], isError: true });
    }
    default:
      return rpcError(id, -32601, `Method not found: ${message.method}`);
  }
});
