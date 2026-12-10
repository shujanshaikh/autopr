import { subAgentStreamKey } from "@autopr/shared/sub-agent";
import { streams } from "@trigger.dev/sdk";
import type { UIMessageChunk } from "ai";
import { Context, Effect, Layer, Schema } from "effect";

import { AGENT_STREAM_ID } from "#/lib/trigger-agent-contract";

export const agentUIStream = streams.define<UIMessageChunk>({ id: AGENT_STREAM_ID });

export const subAgentUIStream = (toolCallId: string) => streams.define<UIMessageChunk>({ id: subAgentStreamKey(toolCallId) });

type Delta = Extract<UIMessageChunk, { type: "text-delta" | "reasoning-delta" | "tool-input-delta" }>;

function deltaKey(chunk: UIMessageChunk): string | undefined {
  switch (chunk.type) {
    case "text-delta":
    case "reasoning-delta":
      return chunk.providerMetadata ? undefined : `${chunk.type}:${chunk.id}`;
    case "tool-input-delta":
      return `${chunk.type}:${chunk.toolCallId}`;
    default:
      return undefined;
  }
}

export function batchDeltas(windowMs = 50): TransformStream<UIMessageChunk, UIMessageChunk> {
  let held: { key: string; chunk: Delta } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = (controller: TransformStreamDefaultController<UIMessageChunk>) => {
    clearTimeout(timer);
    if (held) controller.enqueue(held.chunk);
    held = undefined;
  };
  return new TransformStream<UIMessageChunk, UIMessageChunk>({
    transform(chunk, controller) {
      const key = deltaKey(chunk);
      if (held && key === held.key) {
        const prior = held.chunk;
        held.chunk = prior.type === "tool-input-delta"
          ? { ...prior, inputTextDelta: prior.inputTextDelta + (chunk as typeof prior).inputTextDelta }
          : { ...prior, delta: prior.delta + (chunk as typeof prior).delta };
        return;
      }
      release(controller);
      if (key === undefined) {
        controller.enqueue(chunk);
        return;
      }
      held = { key, chunk: chunk as Delta };
      timer = setTimeout(() => {
        try {
          release(controller);
        } catch {
          held = undefined;
        }
      }, windowMs);
    },
    flush: release,
  });
}

export class AgentStreamError extends Schema.TaggedError<AgentStreamError>()("AgentStreamError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

export class AgentUIStream extends Context.Service<AgentUIStream, {
  append(chunk: UIMessageChunk): Effect.Effect<void, AgentStreamError>;
  pipe(stream: ReadableStream<UIMessageChunk>): Effect.Effect<void, AgentStreamError>;
  pipeSubAgent(toolCallId: string, stream: ReadableStream<UIMessageChunk>): Effect.Effect<void, AgentStreamError>;
}>()("@autopr/web/trigger/streams/AgentUIStream") {
  static readonly layer = Layer.succeed(AgentUIStream, AgentUIStream.of({
    append: (chunk) => Effect.tryPromise({
      try: () => agentUIStream.append(chunk),
      catch: (cause) => new AgentStreamError({ cause }),
    }).pipe(Effect.asVoid, Effect.withSpan("AgentUIStream.append")),
    pipe: (stream) => Effect.tryPromise({
      try: (signal) => agentUIStream.pipe(stream.pipeThrough(batchDeltas()), { signal }).waitUntilComplete(),
      catch: (cause) => new AgentStreamError({ cause }),
    }).pipe(Effect.asVoid, Effect.withSpan("AgentUIStream.pipe")),
    pipeSubAgent: (toolCallId, stream) => Effect.tryPromise({
      try: (signal) => subAgentUIStream(toolCallId).pipe(stream.pipeThrough(batchDeltas()), { signal }).waitUntilComplete(),
      catch: (cause) => new AgentStreamError({ cause }),
    }).pipe(Effect.asVoid, Effect.withSpan("AgentUIStream.pipeSubAgent")),
  }));
}
