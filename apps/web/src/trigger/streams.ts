import { deferMachineToolOutput, type DeferredToolSource } from "@autopr/shared/deferred-tool-content";
import { streams } from "@trigger.dev/sdk";
import type { UIMessageChunk } from "ai";
import { Context, Effect, Layer, Schema } from "effect";

import { AGENT_STREAM_ID } from "#/lib/trigger-agent-contract";

export const agentUIStream = streams.define<UIMessageChunk>({ id: AGENT_STREAM_ID });

export function createToolOutputDeferrer(source: DeferredToolSource): (chunk: UIMessageChunk) => UIMessageChunk {
  const toolNames = new Map<string, string>();
  return (chunk) => {
    switch (chunk.type) {
      case "tool-input-start":
      case "tool-input-available":
        toolNames.set(chunk.toolCallId, chunk.toolName);
        return chunk;
      case "tool-input-error":
      case "tool-output-error":
        toolNames.delete(chunk.toolCallId);
        return chunk;
      case "tool-output-available": {
        const toolName = toolNames.get(chunk.toolCallId);
        if (!chunk.preliminary) toolNames.delete(chunk.toolCallId);
        if (!toolName || chunk.preliminary) return chunk;
        const output = deferMachineToolOutput(toolName, chunk.toolCallId, chunk.output, source);
        return output === chunk.output ? chunk : { ...chunk, output };
      }
      default:
        return chunk;
    }
  };
}

export function deferToolOutputs(source: DeferredToolSource): TransformStream<UIMessageChunk, UIMessageChunk> {
  const defer = createToolOutputDeferrer(source);
  return new TransformStream<UIMessageChunk, UIMessageChunk>({
    transform(chunk, controller) {
      controller.enqueue(defer(chunk));
    },
  });
}

type Delta = Extract<UIMessageChunk, { type: "text-delta" | "reasoning-delta" | "tool-input-delta" }>;

export function stripReasoningMetadata(chunk: UIMessageChunk): UIMessageChunk | undefined {
  switch (chunk.type) {
    case "reasoning-start":
      return chunk.providerMetadata === undefined ? chunk : { type: "reasoning-start", id: chunk.id };
    case "reasoning-delta":
      if (!chunk.delta) return undefined;
      return chunk.providerMetadata === undefined ? chunk : { type: "reasoning-delta", id: chunk.id, delta: chunk.delta };
    case "reasoning-end":
      return chunk.providerMetadata === undefined ? chunk : { type: "reasoning-end", id: chunk.id };
    default:
      return chunk;
  }
}

function deltaKey(chunk: UIMessageChunk): string | undefined {
  switch (chunk.type) {
    case "text-delta":
      return chunk.providerMetadata ? undefined : `${chunk.type}:${chunk.id}`;
    case "reasoning-delta":
      return `${chunk.type}:${chunk.id}`;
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
      const next = stripReasoningMetadata(chunk);
      if (!next) return;
      const key = deltaKey(next);
      if (held && key === held.key) {
        const prior = held.chunk;
        held.chunk = prior.type === "tool-input-delta"
          ? { ...prior, inputTextDelta: prior.inputTextDelta + (next as typeof prior).inputTextDelta }
          : { ...prior, delta: prior.delta + (next as typeof prior).delta };
        return;
      }
      release(controller);
      if (key === undefined) {
        controller.enqueue(next);
        return;
      }
      held = { key, chunk: next as Delta };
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
}>()("@autopr/web/trigger/streams/AgentUIStream") {
  static readonly layer = Layer.succeed(AgentUIStream, AgentUIStream.of({
    append: (chunk) => {
      const next = stripReasoningMetadata(chunk);
      if (!next) return Effect.void;
      return Effect.tryPromise({
        try: () => agentUIStream.append(next),
        catch: (cause) => new AgentStreamError({ cause }),
      }).pipe(Effect.asVoid, Effect.withSpan("AgentUIStream.append"));
    },
    pipe: (stream) => Effect.tryPromise({
      try: (signal) => agentUIStream.pipe(stream.pipeThrough(batchDeltas()), { signal }).waitUntilComplete(),
      catch: (cause) => new AgentStreamError({ cause }),
    }).pipe(Effect.asVoid, Effect.withSpan("AgentUIStream.pipe")),
  }));
}
