import type { RunIssue } from "@autopr/backend/convex/lib/agentRun";
import { Clock, Effect, Option, Predicate, Schema } from "effect";

export type AgentRunIssue = RunIssue;

const NestedError = Schema.Struct({ error: Schema.Struct({ message: Schema.NonEmptyString }) });
const decodeNestedError = Schema.decodeUnknownOption(NestedError);
const decodeEmbeddedError = Schema.decodeUnknownOption(Schema.fromJsonString(NestedError));

function embeddedErrorMessage(message: string): Option.Option<string> {
  const jsonStart = message.indexOf("{");
  const jsonEnd = message.lastIndexOf("}");
  if (jsonStart === -1 || jsonEnd <= jsonStart) return Option.none();
  return Option.map(decodeEmbeddedError(message.slice(jsonStart, jsonEnd + 1)), ({ error }) => error.message);
}

const property = (error: unknown, key: string) => Predicate.hasProperty(error, key) ? error[key] : undefined;

export function displayAgentError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return decodeNestedError(error).pipe(
    Option.map(({ error: nested }) => nested.message),
    Option.orElse(() => embeddedErrorMessage(message)),
    Option.orElse(() => embeddedErrorMessage(String(property(error, "cause") ?? ""))),
    Option.getOrElse(() => message),
  );
}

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
