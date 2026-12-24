import type { ToolGuard, ToolRequest, ToolVerdict } from "@autopr/agent";
import { Context, Deferred, Effect, Layer, Schema } from "effect";

import { questionFor, type Place, type Question } from "./policy";
import type { Approval, Thread } from "./records";
import { Store } from "./store";

export const Answer = Schema.Literals(["once", "always", "deny"]);
export type Answer = typeof Answer.Type;

const DENIED = "The user did not allow this call.";

interface Waiting {
  readonly id: string;
  readonly place: Place;
  readonly request: ToolRequest;
  readonly question: Question;
  readonly verdict: Deferred.Deferred<ToolVerdict>;
}

const describe = ({ id, request, question }: Waiting): Approval => ({
  id,
  toolName: request.toolName,
  toolCallId: request.toolCallId,
  title: question.title,
  detail: question.detail,
  remember: question.remember?.label,
});

const permissionsOf = (thread: Thread) => ({ mode: thread.permissionMode, remembered: thread.remembered });

const makeApprovals = Effect.gen(function* () {
  const store = yield* Store;
  const waiting = new Map<string, Waiting[]>();
  const of = (threadId: string) => waiting.get(threadId) ?? [];
  const announce = (threadId: string) => store.publish("threads", `thread:${threadId}`);

  const remove = (threadId: string, id: string) => {
    const left = of(threadId).filter((item) => item.id !== id);
    if (left.length > 0) waiting.set(threadId, left);
    else waiting.delete(threadId);
  };

  const recheck = Effect.fnUntraced(function* (threadId: string) {
    const permissions = permissionsOf(yield* store.thread(threadId));
    for (const { place, request, verdict } of of(threadId)) {
      if (!questionFor(place, permissions, request)) yield* Deferred.succeed(verdict, { allowed: true });
    }
  });

  const ask = Effect.fn("askForApproval")(function* (threadId: string, place: Place, request: ToolRequest) {
    const thread = yield* store.thread(threadId);
    const question = questionFor(place, permissionsOf(thread), request);
    if (!question) return { allowed: true } satisfies ToolVerdict;
    const item: Waiting = { id: crypto.randomUUID(), place, request, question, verdict: yield* Deferred.make<ToolVerdict>() };
    waiting.set(threadId, [...of(threadId), item]);
    return yield* announce(threadId).pipe(
      Effect.andThen(Deferred.await(item.verdict)),
      Effect.ensuring(Effect.suspend(() => {
        remove(threadId, item.id);
        return announce(threadId);
      })),
    );
  });

  return {
    pending: (threadId: string) => of(threadId).map(describe),
    guard: Effect.fnUntraced(function* (threadId: string, place: Place) {
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      return ((request, signal) => run(ask(threadId, place, request), signal ? { signal } : undefined)) satisfies ToolGuard;
    }),
    answer: Effect.fn("answerApproval")(function* (threadId: string, id: string, answer: Answer) {
      const item = of(threadId).find((candidate) => candidate.id === id);
      if (!item) return;
      const key = item.question.remember?.key;
      if (answer === "always" && key) {
        yield* store.changeThread(threadId, ({ remembered }) => ({ remembered: [...new Set([...remembered, key])] }));
      }
      const verdict: ToolVerdict = answer === "deny" ? { allowed: false, reason: DENIED } : { allowed: true };
      yield* Deferred.succeed(item.verdict, verdict);
      if (answer === "always") yield* recheck(threadId);
    }),
    recheck,
  };
});

export class Approvals extends Context.Service<Approvals, Effect.Success<typeof makeApprovals>>()("@autopr/local/Approvals") {
  static readonly layer = Layer.effect(Approvals, makeApprovals);
}
