import { type HarnessLine, parseHarnessLine } from "./events";
import { Duration, Effect, Schema, Stream } from "effect";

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

const MAX_STREAM_FAILURES = 30;
const RECONNECT_DELAY = Duration.seconds(1);
const failureDelay = (failures: number) => Duration.min(Duration.millis(500 * 2 ** Math.min(failures, 4)), Duration.seconds(5));

export function harnessEvents(sandboxId: string, promptId: string): Stream.Stream<HarnessLine, SandboxError, BoatApi> {
  return Stream.suspend(() => {
    let failures = 0;
    const failed = (error: SandboxError) => {
      failures += 1;
      return failures >= MAX_STREAM_FAILURES
        ? Stream.fail(error)
        : Stream.drain(Stream.fromEffect(Effect.sleep(failureDelay(failures))));
    };
    const connection = Stream.suspend(() => {
      let received = false;
      let errored = false;
      return Stream.unwrap(BoatApi.use((api) =>
        Effect.succeed(api.lines("/sandboxes/{sandboxId}/events/stream", { sandboxId, query: { promptId } })))).pipe(
        Stream.map(parseHarnessLine),
        Stream.filter((line): line is HarnessLine => line !== undefined),
        Stream.mapEffect((line) => line.type === "error"
          ? Effect.fail(new SandboxError({ sandboxId, reason: new SandboxProviderFailure({ message: line.message }) }))
          : Effect.succeed(line)),
        Stream.tap(() => Effect.sync(() => {
          received = true;
        })),
        Stream.catch((error) => {
          errored = true;
          return failed(error);
        }),
        Stream.concat(Stream.suspend(() => {
          if (errored) return Stream.empty;
          if (received) return Stream.drain(Stream.fromEffect(Effect.sleep(RECONNECT_DELAY)));
          return failed(new SandboxError({
            sandboxId,
            reason: new SandboxProviderFailure({ message: "Boat's event stream kept closing without sending any events." }),
          }));
        })),
      );
    });
    return connection.pipe(
      Stream.forever,
      Stream.takeUntil((line) => line.type === "done"),
    );
  });
}
