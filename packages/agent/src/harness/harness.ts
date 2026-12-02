import { type HarnessLine, parseHarnessLine } from "./events";
import { Effect, Schedule, Schema, Stream } from "effect";

import { LenientOptional } from "../internal/schema";
import { BoatApi } from "../sandbox/boat";
import { SandboxError, SandboxProviderFailure } from "../sandbox/errors";

export type HarnessProvider = "claude-code" | "codex";

export interface HarnessPrompt {
  readonly provider: HarnessProvider;
  readonly prompt: string;
  readonly model?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly conversationId?: string | undefined;
}

const PromptResponse = Schema.Struct({ promptId: Schema.String, conversationId: Schema.String });
const PromptRunResponse = Schema.Struct({
  promptRun: Schema.Struct({ status: Schema.String, done: LenientOptional(Schema.Boolean) }),
});

const unexpected = (sandboxId: string, what: string) => () =>
  new SandboxError({ sandboxId, reason: new SandboxProviderFailure({ message: `Boat returned an unexpected ${what} response.` }) });

export const promptHarness = Effect.fnUntraced(function* (sandboxId: string, request: HarnessPrompt) {
  const api = yield* BoatApi;
  const response = yield* api.request("POST", "/sandboxes/{sandboxId}/prompt", {
    sandboxId,
    body: {
      provider: request.provider,
      prompt: request.prompt,
      ...(request.model ? { model: request.model } : {}),
      ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
      ...(request.conversationId ? { conversationId: request.conversationId } : { new: true }),
    },
  });
  return yield* Schema.decodeUnknownEffect(PromptResponse)(response).pipe(Effect.mapError(unexpected(sandboxId, "prompt")));
});

export const harnessPromptStatus = Effect.fnUntraced(function* (sandboxId: string, promptId: string) {
  const api = yield* BoatApi;
  const response = yield* api.request("GET", "/sandboxes/{sandboxId}/prompts/{promptId}", { sandboxId, params: { promptId } });
  const { promptRun } = yield* Schema.decodeUnknownEffect(PromptRunResponse)(response).pipe(
    Effect.mapError(unexpected(sandboxId, "prompt status")),
  );
  return promptRun;
});

export const interruptHarness = (sandboxId: string, conversationId: string) =>
  BoatApi.use((api) =>
    api.request("POST", "/sandboxes/{sandboxId}/interrupt", { sandboxId, query: { conversation: conversationId }, body: {} })).pipe(
    Effect.asVoid,
  );

export const writeSandboxFile = (sandboxId: string, path: string, bytes: Uint8Array) =>
  BoatApi.use((api) =>
    api.request("PUT", "/sandboxes/{sandboxId}/files", {
      sandboxId,
      body: { path, content: Buffer.from(bytes).toString("base64"), encoding: "base64" },
    })).pipe(Effect.asVoid);

const STREAM_RETRIES = Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("5 seconds")]).pipe(
  Schedule.setInputType<SandboxError>(),
  Schedule.while(({ attempt }) => attempt < 30),
);

const RECONNECT_DELAY = "1 second";

export function harnessEvents(sandboxId: string, promptId: string): Stream.Stream<HarnessLine, SandboxError, BoatApi> {
  const connection = Stream.unwrap(BoatApi.use((api) =>
    Effect.succeed(api.lines("/sandboxes/{sandboxId}/events/stream", { sandboxId, query: { promptId } })))).pipe(
    Stream.map(parseHarnessLine),
    Stream.filter((line): line is HarnessLine => line !== undefined),
    Stream.mapEffect((line) => line.type === "error"
      ? Effect.fail(new SandboxError({ sandboxId, reason: new SandboxProviderFailure({ message: line.message }) }))
      : Effect.succeed(line)),
    Stream.concat(Stream.drain(Stream.fromEffect(Effect.sleep(RECONNECT_DELAY)))),
  );
  return connection.pipe(
    Stream.forever,
    Stream.takeUntil((line) => line.type === "done"),
    Stream.retry(STREAM_RETRIES),
  );
}
