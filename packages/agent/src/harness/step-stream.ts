import type { UIMessageChunk } from "ai";

type OpenCall = { readonly toolName: string; readonly dynamic?: boolean | undefined; input?: unknown; complete: boolean };

export class StepStream {
  private started = false;
  private readonly blocks = new Map<string, "text-end" | "reasoning-end">();
  private readonly calls = new Map<string, OpenCall>();

  write(chunk: UIMessageChunk): UIMessageChunk[] {
    let next = chunk;
    switch (chunk.type) {
      case "start-step":
      case "finish-step":
      case "error":
      case "abort":
      case "custom":
        return [];
      case "text-start":
        this.blocks.set(chunk.id, "text-end");
        break;
      case "reasoning-start":
        this.blocks.set(chunk.id, "reasoning-end");
        next = { type: "reasoning-start", id: chunk.id };
        break;
      case "reasoning-delta":
        if (!chunk.delta) return [];
        next = { type: "reasoning-delta", id: chunk.id, delta: chunk.delta };
        break;
      case "text-end":
        this.blocks.delete(chunk.id);
        break;
      case "reasoning-end":
        this.blocks.delete(chunk.id);
        next = { type: "reasoning-end", id: chunk.id };
        break;
      case "tool-input-start":
        this.calls.set(chunk.toolCallId, { toolName: chunk.toolName, dynamic: chunk.dynamic, complete: false });
        break;
      case "tool-input-available":
        this.calls.set(chunk.toolCallId, { toolName: chunk.toolName, dynamic: chunk.dynamic, input: chunk.input, complete: true });
        break;
      case "tool-output-available":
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
      ...Array.from(this.blocks, ([id, type]): UIMessageChunk => ({ type, id })),
      ...Array.from(this.calls, ([toolCallId, { toolName, dynamic, input, complete }]): UIMessageChunk => {
        const call = { toolCallId, errorText: unfinishedCall(toolName), ...(dynamic ? { dynamic } : {}) };
        return complete ? { type: "tool-output-error", ...call } : { type: "tool-input-error", ...call, toolName, input: input ?? null };
      }),
      { type: "finish-step" },
    ];
  }
}
