import type { UIMessageChunk } from "ai";

import { replayedOptions } from "./conversation";
import type { ProviderOptions } from "./model";

type OpenCall = { readonly toolName: string; readonly dynamic?: boolean | undefined; input?: unknown; complete: boolean };

function withReplayedMetadata(chunk: UIMessageChunk): UIMessageChunk {
  if (!("providerMetadata" in chunk) || chunk.type.startsWith("reasoning")) return chunk;
  const { providerMetadata, ...rest } = chunk;
  const { providerOptions } = replayedOptions(providerMetadata as ProviderOptions | undefined);
  return (providerOptions ? { ...rest, providerMetadata: providerOptions } : rest) as UIMessageChunk;
}

export class StepStream {
  private started = false;
  private readonly blocks = new Map<string, Extract<UIMessageChunk, { type: "text-end" | "reasoning-end" }>>();
  private readonly calls = new Map<string, OpenCall>();

  write(received: UIMessageChunk): UIMessageChunk[] {
    const chunk = withReplayedMetadata(received);
    let next = chunk;
    switch (chunk.type) {
      case "start-step":
      case "finish-step":
      case "error":
      case "abort":
      case "custom":
        return [];
      case "text-start":
      case "reasoning-start": {
        const type = chunk.type === "text-start" ? "text-end" : "reasoning-end";
        const key = `${type}:${chunk.id}`;
        const previous = this.blocks.get(key);
        if (previous) this.blocks.delete(key);
        this.blocks.set(key, { type, id: chunk.id });
        if (chunk.type === "reasoning-start") next = { type: "reasoning-start", id: chunk.id };
        if (previous) return [previous, next];
        break;
      }
      case "reasoning-delta":
        if (!chunk.delta) return [];
        next = { type: "reasoning-delta", id: chunk.id, delta: chunk.delta };
        break;
      case "text-end":
      case "reasoning-end":
        if (!this.blocks.delete(`${chunk.type}:${chunk.id}`)) return [];
        if (chunk.type === "reasoning-end") next = { type: "reasoning-end", id: chunk.id };
        break;
      case "tool-input-start":
        this.calls.set(chunk.toolCallId, { toolName: chunk.toolName, dynamic: chunk.dynamic, complete: false });
        break;
      case "tool-input-available":
        this.calls.set(chunk.toolCallId, { toolName: chunk.toolName, dynamic: chunk.dynamic, input: chunk.input, complete: true });
        break;
      case "tool-output-available":
        if (chunk.preliminary && !this.calls.get(chunk.toolCallId)?.complete) return [];
        if (!chunk.preliminary) this.calls.delete(chunk.toolCallId);
        break;
      case "tool-input-error":
      case "tool-output-error":
        this.calls.delete(chunk.toolCallId);
        break;
      default:
        break;
    }
    if (this.started) return [next];
    this.started = true;
    return [{ type: "start-step" }, next];
  }

  close(unfinishedCall: (toolName: string) => string): UIMessageChunk[] {
    if (!this.started) return [];
    return [
      ...this.blocks.values(),
      ...Array.from(this.calls, ([toolCallId, { toolName, dynamic, input, complete }]): UIMessageChunk => {
        const call = { toolCallId, errorText: unfinishedCall(toolName), ...(dynamic ? { dynamic } : {}) };
        return complete ? { type: "tool-output-error", ...call } : { type: "tool-input-error", ...call, toolName, input: input ?? null };
      }),
      { type: "finish-step" },
    ];
  }
}
