import type { UIMessage, UIMessageChunk } from "ai";

type Part = UIMessage["parts"][number];
type Draft = Record<string, unknown>;

export class TurnRecorder {
  readonly parts: Part[];
  version = 0;
  private readonly open = new Map<string, Draft>();
  private readonly tools = new Map<string, Draft>();

  constructor(initial: readonly Part[] = []) {
    this.parts = [...initial];
  }

  private add(draft: Draft) {
    this.parts.push(draft as Part);
    return draft;
  }

  private tool(chunk: { toolCallId: string; toolName?: string; dynamic?: boolean | undefined }) {
    const existing = this.tools.get(chunk.toolCallId);
    if (existing) return existing;
    const draft = this.add(chunk.dynamic
      ? { type: "dynamic-tool", toolName: chunk.toolName ?? "tool", toolCallId: chunk.toolCallId }
      : { type: `tool-${chunk.toolName ?? "tool"}`, toolCallId: chunk.toolCallId });
    this.tools.set(chunk.toolCallId, draft);
    return draft;
  }

  apply(chunk: UIMessageChunk) {
    switch (chunk.type) {
      case "start-step":
        this.add({ type: "step-start" });
        break;
      case "finish-step":
        this.open.clear();
        return;
      case "text-start":
      case "reasoning-start": {
        const type = chunk.type === "text-start" ? "text" : "reasoning";
        const metadata = chunk.providerMetadata ? { providerMetadata: chunk.providerMetadata } : {};
        this.open.set(`${type}:${chunk.id}`, this.add({ type, text: "", state: "streaming", ...metadata }));
        break;
      }
      case "text-delta":
      case "reasoning-delta": {
        const draft = this.open.get(`${chunk.type === "text-delta" ? "text" : "reasoning"}:${chunk.id}`);
        if (!draft) return;
        draft.text = `${String(draft.text)}${chunk.delta}`;
        if (chunk.providerMetadata) draft.providerMetadata = chunk.providerMetadata;
        break;
      }
      case "text-end":
      case "reasoning-end": {
        const key = `${chunk.type === "text-end" ? "text" : "reasoning"}:${chunk.id}`;
        const draft = this.open.get(key);
        if (!draft) return;
        draft.state = "done";
        if (chunk.providerMetadata) draft.providerMetadata = chunk.providerMetadata;
        this.open.delete(key);
        break;
      }
      case "tool-input-start": {
        const draft = this.tool(chunk);
        draft.state = "input-streaming";
        draft.input = undefined;
        if (chunk.providerMetadata) draft.callProviderMetadata = chunk.providerMetadata;
        break;
      }
      case "tool-input-available": {
        const draft = this.tool(chunk);
        draft.state = "input-available";
        draft.input = chunk.input;
        if (chunk.providerMetadata) draft.callProviderMetadata = chunk.providerMetadata;
        break;
      }
      case "tool-input-error": {
        const draft = this.tool(chunk);
        draft.state = "output-error";
        draft.input = undefined;
        draft.rawInput = chunk.input;
        draft.errorText = chunk.errorText;
        break;
      }
      case "tool-output-available": {
        const draft = this.tool(chunk);
        draft.state = "output-available";
        draft.output = chunk.output;
        if (chunk.preliminary) draft.preliminary = true;
        else delete draft.preliminary;
        break;
      }
      case "tool-output-error": {
        const draft = this.tool(chunk);
        draft.state = "output-error";
        draft.errorText = chunk.errorText;
        delete draft.preliminary;
        break;
      }
      case "custom":
        this.add({ type: "custom", kind: chunk.kind, ...(chunk.providerMetadata ? { providerMetadata: chunk.providerMetadata } : {}) });
        break;
      default:
        if (!chunk.type.startsWith("data-")) return;
        this.add({ type: chunk.type, data: (chunk as { data: unknown }).data });
    }
    this.version += 1;
  }
}
