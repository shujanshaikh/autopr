import { jsonSchema, tool, type ToolSet } from "ai";
import { Effect, Predicate, Schema } from "effect";

export interface ToolCallContext {
  readonly toolCallId?: string | undefined;
}

export interface AgentTool<R = never> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly call: (input: unknown, context?: ToolCallContext) => Effect.Effect<string, unknown, R>;
}

type ToolSchema = Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never };

export function agentTool<S extends ToolSchema, R>(
  name: string,
  description: string,
  schema: S,
  action: (input: S["Type"], context: ToolCallContext) => Effect.Effect<string, unknown, R>,
): AgentTool<R> {
  const document = Schema.toJsonSchemaDocument(schema);
  if (!Predicate.isObject(document.schema) || document.schema.type !== "object") {
    throw new Error(`Tool ${name}: the input schema must be a Schema.Struct, because Anthropic and OpenAI reject a tool list whose input is not a top-level object.`);
  }
  if (JSON.stringify(document).includes("\"NaN\"")) {
    throw new Error(`Tool ${name}: use Schema.Finite instead of Schema.Number, because Anthropic and OpenAI reject a tool list whose numbers may be NaN or Infinity.`);
  }
  const root: Record<string, unknown> = { ...document.schema };
  return {
    name,
    description,
    inputSchema: { ...root, ...(Object.keys(document.definitions).length > 0 ? { $defs: document.definitions } : {}) },
    call: (input, context = {}) => Effect.flatMap(Schema.decodeUnknownEffect(schema)(input ?? {}), (decoded) => action(decoded, context)),
  };
}

export type RunToolEffect<R> = <A>(effect: Effect.Effect<A, unknown, R>, signal: AbortSignal | undefined) => Promise<A>;

export function modelTools<R>(tools: ReadonlyArray<AgentTool<R>>, run: RunToolEffect<R>): ToolSet {
  return Object.fromEntries(tools.map((definition) => [definition.name, tool({
    description: definition.description,
    inputSchema: jsonSchema(definition.inputSchema),
    execute: (input: unknown, { abortSignal, toolCallId }) => run(definition.call(input, { toolCallId }), abortSignal),
  })]));
}
