import { subAgentStreamKey } from "@autopr/shared/sub-agent";
import { streams } from "@trigger.dev/sdk";
import type { UIMessageChunk } from "ai";
import { Context, Effect, Layer, Schema } from "effect";

import { AGENT_STREAM_ID } from "#/lib/trigger-agent-contract";

export const agentUIStream = streams.define<UIMessageChunk>({ id: AGENT_STREAM_ID });

export const subAgentUIStream = (toolCallId: string) => streams.define<UIMessageChunk>({ id: subAgentStreamKey(toolCallId) });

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
      try: (signal) => agentUIStream.pipe(stream, { signal }).waitUntilComplete(),
      catch: (cause) => new AgentStreamError({ cause }),
    }).pipe(Effect.asVoid, Effect.withSpan("AgentUIStream.pipe")),
    pipeSubAgent: (toolCallId, stream) => Effect.tryPromise({
      try: (signal) => subAgentUIStream(toolCallId).pipe(stream, { signal }).waitUntilComplete(),
      catch: (cause) => new AgentStreamError({ cause }),
    }).pipe(Effect.asVoid, Effect.withSpan("AgentUIStream.pipeSubAgent")),
  }));
}
