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
    case "reasoning-delta":
      return chunk.providerMetadata ? undefined : `${chunk.type}:${chunk.id}`;
    case "tool-input-delta":
      return `${chunk.type}:${chunk.toolCallId}`;
    default:
      return undefined;
  }
}

const isJoinable = (chunk: UIMessageChunk): chunk is Delta => deltaKey(chunk) !== undefined;

export function joinDeltas(prior: UIMessageChunk, next: UIMessageChunk): Delta | undefined {
  if (!isJoinable(prior) || !isJoinable(next) || deltaKey(prior) !== deltaKey(next)) return undefined;
  if (prior.type === "tool-input-delta") {
    return next.type === "tool-input-delta" ? { ...prior, inputTextDelta: prior.inputTextDelta + next.inputTextDelta } : undefined;
  }
  return next.type === "tool-input-delta" ? undefined : { ...prior, delta: prior.delta + next.delta };
}

export function batchDeltas(windowMs = 50): TransformStream<UIMessageChunk, UIMessageChunk> {
  let held: Delta | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = (controller: TransformStreamDefaultController<UIMessageChunk>) => {
    clearTimeout(timer);
    if (held) controller.enqueue(held);
    held = undefined;
  };
  return new TransformStream<UIMessageChunk, UIMessageChunk>({
    transform(chunk, controller) {
      const next = stripReasoningMetadata(chunk);
      if (!next) return;
      const joined = held && joinDeltas(held, next);
      if (joined) {
        held = joined;
        return;
      }
      release(controller);
      if (!isJoinable(next)) {
        controller.enqueue(next);
        return;
      }
      held = next;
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
