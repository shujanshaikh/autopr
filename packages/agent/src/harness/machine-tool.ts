import type { MachineToolOutput } from "@autopr/shared/deferred-tool-content";
import { tool, type FlexibleSchema, type Tool } from "ai";
import { Effect, Schema } from "effect";

import type { SandboxError } from "../sandbox/errors";
import type { RunToolEffect } from "../tool";
import { toolResultOutput } from "./conversation";

export class ToolFailed extends Schema.TaggedError<ToolFailed>()("ToolFailed", {
  message: Schema.String,
}) {}

type ModelOutput = NonNullable<Tool<unknown, MachineToolOutput, Record<string, never>>["toModelOutput"]>;

export interface MachineTool<Input> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: FlexibleSchema<Input>;
  readonly call: (input: Input, toolCallId: string) => Effect.Effect<string, ToolFailed | SandboxError>;
  readonly toModelOutput?: ModelOutput;
}

export function machineTool<Input>(run: RunToolEffect<never>, definition: MachineTool<Input>): Record<string, Tool> {
  const { name, description, inputSchema } = definition;
  return {
    [name]: tool<Input, MachineToolOutput, Record<string, never>>({
      description,
      inputSchema,
      execute: (input, { abortSignal, toolCallId }) => run(
        definition.call(input as Input, toolCallId).pipe(
          Effect.match({
            onSuccess: (text): MachineToolOutput => ({ ok: true, text }),
            onFailure: ({ message }): MachineToolOutput => ({ ok: false, text: message }),
          }),
          Effect.withSpan(`MachineTool.${name}`),
        ),
        abortSignal,
      ),
      toModelOutput: definition.toModelOutput ?? (({ output }) => toolResultOutput(name, output)),
    }) as Tool,
  };
}
