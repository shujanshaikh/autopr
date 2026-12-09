import { subAgentStreamKey } from "@autopr/shared/sub-agent";
import { streams } from "@trigger.dev/sdk";
import type { UIMessageChunk } from "ai";
import { Context, Effect, Layer, Schema } from "effect";

import { AGENT_STREAM_ID } from "#/lib/trigger-agent-contract";

export const agentUIStream = streams.define<UIMessageChunk>({ id: AGENT_STREAM_ID });

export const subAgentUIStream = (toolCallId: string) => streams.define<UIMessageChunk>({ id: subAgentStreamKey(toolCallId) });

const DELTA_WINDOW_MS = 50;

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

function joinDeltas(held: Delta, next: Delta): Delta {
  return held.type === "tool-input-delta"
    ? { ...held, inputTextDelta: held.inputTextDelta + (next as typeof held).inputTextDelta }
    : { ...held, delta: held.delta + (next as typeof held).delta };
}

export function batchDeltas(windowMs = DELTA_WINDOW_MS): TransformStream<UIMessageChunk, UIMessageChunk> {
  let held: { key: string; chunk: Delta } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = (controller: TransformStreamDefaultController<UIMessageChunk>) => {
    clearTimeout(timer);
    timer = undefined;
    const chunk = held?.chunk;
    held = undefined;
    if (chunk) controller.enqueue(chunk);
  };
  return new TransformStream<UIMessageChunk, UIMessageChunk>({
    transform(chunk, controller) {
      const key = deltaKey(chunk);
      if (held && key === held.key) {
        held.chunk = joinDeltas(held.chunk, chunk as Delta);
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
