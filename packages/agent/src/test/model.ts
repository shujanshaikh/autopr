import { createSandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { Effect } from "effect";

import type { SandboxSession, SdkSandboxHandle } from "../sandbox/handle";

type StreamResult = Extract<NonNullable<ConstructorParameters<typeof MockLanguageModelV4>[0]>["doStream"], readonly unknown[]>[number];
type GenerateResult = Extract<NonNullable<ConstructorParameters<typeof MockLanguageModelV4>[0]>["doGenerate"], readonly unknown[]>[number];

const usageOf = (inputTokens = 100) => ({
  inputTokens: { total: inputTokens, noCache: inputTokens - 40, cacheRead: 40, cacheWrite: 0 },
  outputTokens: { total: 20, text: 20, reasoning: 0 },
});
const usage = usageOf();
const cutOff = { unified: "length" as const, raw: "max_tokens" };

export type ScriptedStep =
  | { readonly tool: string; readonly id: string; readonly input: unknown; readonly inputTokens?: number; readonly cutOff?: boolean }
  | { readonly text: string; readonly cutOff?: boolean; readonly inputTokens?: number; readonly then?: Error }
  | { readonly error: Error }
  | { readonly hang: true };

function streamed(step: ScriptedStep): StreamResult {
  if ("hang" in step) return { stream: new ReadableStream({ start: (controller) => controller.enqueue({ type: "stream-start", warnings: [] }) }) };
  if ("error" in step) {
    return { stream: convertArrayToReadableStream([{ type: "stream-start", warnings: [] }, { type: "error", error: step.error }]) };
  }
  if ("text" in step) {
    return {
      stream: convertArrayToReadableStream([
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "text" },
        { type: "text-delta", id: "text", delta: step.text },
        { type: "text-end", id: "text" },
        ...(step.then
          ? [{ type: "error" as const, error: step.then }]
          : [{ type: "finish" as const, finishReason: step.cutOff ? cutOff : { unified: "stop" as const, raw: "end_turn" }, usage: usageOf(step.inputTokens) }]),
      ]),
    };
  }
  const input = JSON.stringify(step.input);
  return {
    stream: convertArrayToReadableStream([
      { type: "stream-start", warnings: [] },
      { type: "tool-input-start", id: step.id, toolName: step.tool },
      { type: "tool-input-delta", id: step.id, delta: input },
      { type: "tool-input-end", id: step.id },
      { type: "tool-call", toolCallId: step.id, toolName: step.tool, input },
      { type: "finish", finishReason: step.cutOff ? cutOff : { unified: "tool-calls", raw: "tool_use" }, usage: usageOf(step.inputTokens) },
    ]),
  };
}

function generated(step: ScriptedStep): GenerateResult {
  if ("hang" in step) throw new Error("A hanging step needs a streamed call.");
  if ("error" in step) throw step.error;
  return "text" in step
    ? { content: [{ type: "text", text: step.text }], finishReason: { unified: "stop", raw: "end_turn" }, usage, warnings: [] }
    : {
        content: [{ type: "tool-call", toolCallId: step.id, toolName: step.tool, input: JSON.stringify(step.input) }],
        finishReason: { unified: "tool-calls", raw: "tool_use" },
        usage,
        warnings: [],
      };
}

export function scriptedModel(...steps: ScriptedStep[]) {
  let next = 0;
  const step = () => {
    const current = steps[next];
    next += 1;
    if (!current) throw new Error("The scripted model was asked for more steps than the test wrote.");
    return current;
  };
  return new MockLanguageModelV4({ doStream: async () => streamed(step()), doGenerate: async () => generated(step()) });
}

export function promptText(model: MockLanguageModelV4, call: number) {
  return JSON.stringify((model.doStreamCalls[call] ?? model.doGenerateCalls[call])?.prompt);
}

export type MemoryCommand = (context: { args: string[]; stdout: (text: string) => void }) => number;

export async function memorySession(options: {
  readonly handlers?: Record<string, MemoryCommand>;
  readonly scripts?: (command: string) => string | undefined;
  readonly workDir?: string;
} = {}): Promise<SandboxSession> {
  const provider = memory({ handlers: options.handlers ?? {} });
  const exec = provider.exec.bind(provider);
  provider.exec = async (id, input) => {
    const stdout = options.scripts?.(input.command);
    if (stdout === undefined) return exec(id, input);
    if (stdout) input.onChunk({ stream: "stdout", text: stdout });
    return { exitCode: 0, timedOut: false };
  };
  const sdk = await createSandbox(provider) as unknown as SdkSandboxHandle;
  return {
    sandbox: { id: "machine-1", name: undefined, labels: {}, keepAlive: Effect.void, attach: Effect.succeed(sdk) },
    sdk,
    workDir: options.workDir ?? "/workspace",
  };
}
