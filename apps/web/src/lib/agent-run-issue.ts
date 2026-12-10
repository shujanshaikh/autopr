import type { RunIssue } from "@autopr/backend/convex/lib/agentRun";
import { Predicate } from "effect";

export type AgentRunIssue = RunIssue;

export const errorProperty = (error: unknown, key: string) => Predicate.hasProperty(error, key) ? error[key] : undefined;

function nestedErrorMessage(value: unknown): string | undefined {
  if (!Predicate.isObject(value) || !Predicate.isObject(value.error)) return undefined;
  const message = value.error.message;
  return Predicate.isString(message) && message.length > 0 ? message : undefined;
}

function embeddedErrorMessage(message: string): string | undefined {
  const jsonStart = message.indexOf("{");
  const jsonEnd = message.lastIndexOf("}");
  if (jsonStart === -1 || jsonEnd <= jsonStart) return undefined;
  try {
    return nestedErrorMessage(JSON.parse(message.slice(jsonStart, jsonEnd + 1)));
  } catch {
    return undefined;
  }
}

export function displayAgentError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return nestedErrorMessage(error)
    ?? embeddedErrorMessage(message)
    ?? embeddedErrorMessage(String(errorProperty(error, "cause") ?? ""))
    ?? message;
}
