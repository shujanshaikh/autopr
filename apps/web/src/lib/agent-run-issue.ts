import type { RunIssue } from "@autopr/backend/convex/lib/agentRun";
import { Clock, Effect, Option, Predicate, Schema } from "effect";

export type AgentRunIssue = RunIssue;

/** Provider errors that carry their readable message as `{ error: { message } }`. */
const NestedError = Schema.Struct({ error: Schema.Struct({ message: Schema.NonEmptyString }) });
const decodeNestedError = Schema.decodeUnknownOption(NestedError);
const decodeEmbeddedError = Schema.decodeUnknownOption(Schema.fromJsonString(NestedError));

/** The `{ error: { message } }` JSON object some providers embed in an error message. */
function embeddedErrorMessage(message: string): Option.Option<string> {
  const jsonStart = message.indexOf("{");
  const jsonEnd = message.lastIndexOf("}");
  if (jsonStart === -1 || jsonEnd <= jsonStart) return Option.none();
  return Option.map(decodeEmbeddedError(message.slice(jsonStart, jsonEnd + 1)), ({ error }) => error.message);
}

const property = (error: unknown, key: string) => Predicate.hasProperty(error, key) ? error[key] : undefined;

/** The most readable message an agent failure carries, for the thread and the chat UI. */
export function displayAgentError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return decodeNestedError(error).pipe(
    Option.map(({ error: nested }) => nested.message),
    Option.orElse(() => embeddedErrorMessage(message)),
    Option.orElse(() => embeddedErrorMessage(String(property(error, "cause") ?? ""))),
    Option.getOrElse(() => message),
  );
}

/** The issue a failed run records on its thread, stamped with the current time. */
export const agentRunIssueFromError = Effect.fnUntraced(function* (error: unknown, runId: string, attempt: number) {
  const stepName = property(error, "stepName");
  const errorAttempt = property(error, "attempt");
  const retryCount = property(error, "retryCount");
  const issue: AgentRunIssue = {
    runId,
    stepName: Predicate.isString(stepName) && stepName.length > 0 ? stepName : undefined,
    attempt: Predicate.isNumber(errorAttempt) && Number.isFinite(errorAttempt) ? errorAttempt : attempt,
    retryCount: Predicate.isNumber(retryCount) && Number.isFinite(retryCount) ? retryCount : Math.max(0, attempt - 1),
    message: displayAgentError(error),
    errorStack: error instanceof Error ? error.stack : undefined,
    occurredAt: yield* Clock.currentTimeMillis,
  };
  return issue;
});
