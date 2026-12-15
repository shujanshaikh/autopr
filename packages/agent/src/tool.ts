import { jsonSchema, tool, type FlexibleSchema, type ToolSet } from "ai";
import { Effect, Predicate, Result, Schema } from "effect";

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

function objectSchema(schema: ToolSchema): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(schema);
  const root: Record<string, unknown> = Predicate.isObject(document.schema) && document.schema.type === "object"
    ? { ...document.schema }
    : { type: "object", properties: {} };
  return { ...root, ...(Object.keys(document.definitions).length > 0 ? { $defs: document.definitions } : {}) };
}

export function toolInput<S extends ToolSchema>(schema: S, prepare: (input: unknown) => unknown = (input) => input): FlexibleSchema<S["Type"]> {
  const decode = Schema.decodeUnknownResult(schema);
  return jsonSchema<S["Type"]>(objectSchema(schema), {
    validate: (input) => Result.match(decode(prepare(input)), {
      onSuccess: (value) => ({ success: true as const, value }),
      onFailure: (error) => ({ success: false as const, error }),
    }),
  });
}

export function agentTool<S extends ToolSchema, R>(
  name: string,
  description: string,
  schema: S,
  action: (input: S["Type"], context: ToolCallContext) => Effect.Effect<string, unknown, R>,
): AgentTool<R> {
  return {
    name,
    description,
    inputSchema: objectSchema(schema),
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
