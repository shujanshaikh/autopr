import "@tanstack/react-start/server-only";

import { harnessEvents, harnessMessageParts, HarnessTurn, interruptHarness, promptHarness } from "@autopr/agent";
import { SANDBOX_HOME, Sandboxes } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { storedAgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { threadMachineTarget } from "@autopr/backend/convex/lib/threadMachine";
import { Effect, Option, Schema, Stream } from "effect";

import { ConvexServer } from "#/lib/convex-server";
import { harnessCatalog } from "#/lib/harness-catalog-server";
import { harnessesWithKeys, readHarnessKeys } from "#/lib/harness-keys-server";
import { withModelLease } from "#/lib/llm-lease-server";

export class TextGenerationError extends Schema.TaggedError<TextGenerationError>()("TextGenerationError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class ThreadMachinePreparing extends Schema.TaggedError<ThreadMachinePreparing>()("ThreadMachinePreparing", {}) {
  override get message() {
    return "This thread's machine is still being prepared.";
  }
}

const GENERATION_TIMEOUT = "2 minutes";

const NO_TOOLS = "Answer from the text below only. Do not use any tools, and reply with nothing but the JSON object.";

export const generateHarnessText = Effect.fn("generateHarnessText")(function* (options: { threadId: string; prompt: string }) {
  const convex = yield* ConvexServer;
  const thread = yield* convex.query(api.threads.get, { threadId: options.threadId });
  if (!thread) return yield* new TextGenerationError({ message: "The thread is gone." });
  const machine = thread.parentThreadId ? (yield* convex.query(api.threads.get, { threadId: thread.parentThreadId })) ?? thread : thread;
  const target = threadMachineTarget(machine);
  if (!target) return yield* new ThreadMachinePreparing();
  const sandboxes = yield* Sandboxes;
  yield* sandboxes.start(target.sandboxId);
  const session = yield* sandboxes.session({ sandboxId: target.sandboxId, workDir: machine.worktreePath ?? SANDBOX_HOME });
  yield* withModelLease(session, { threadId: machine.threadId, holder: `text:${crypto.randomUUID()}` });
  const provider = storedAgentProvider(thread.agentProvider)
    ?? harnessesWithKeys(yield* readHarnessKeys(thread.authorId))[0]
    ?? "claude-code";
  const catalog = yield* Effect.option(harnessCatalog);
  const model = Option.getOrUndefined(Option.map(catalog, (models) => models[provider].utilityModel));
  const posted = yield* promptHarness(target.sandboxId, { provider, model, prompt: `${NO_TOOLS}\n\n${options.prompt}` });
  const turn = new HarnessTurn();
  yield* harnessEvents(target.sandboxId, posted.promptId).pipe(
    Stream.runForEach((line) => Effect.sync(() => void turn.apply(line))),
    Effect.timeout(GENERATION_TIMEOUT),
    Effect.onError(() => interruptHarness(target.sandboxId, posted.conversationId).pipe(Effect.ignore)),
  );
  const text = harnessMessageParts(turn.parts(true)).flatMap((part) => part.type === "text" ? [part.text] : []).join("\n").trim();
  if (turn.outcome?.status !== "finished" || !text) {
    return yield* new TextGenerationError({ message: turn.outcome?.error ?? "The harness returned no text." });
  }
  return text;
}, Effect.scoped, Effect.mapError((error) => error instanceof ThreadMachinePreparing || error instanceof TextGenerationError
  ? error
  : new TextGenerationError({ message: error instanceof Error ? error.message : String(error), cause: error })));
