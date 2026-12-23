import type { MachineToolOutput } from "@autopr/shared/deferred-tool-content";
import { PATCH_TOOL } from "@autopr/shared/patch";
import type { Tool, ToolSet } from "ai";

import type { PatchResult } from "./patch";

export interface ToolRequest {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly input: unknown;
}

export type ToolVerdict = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

export type ToolGuard = (request: ToolRequest, signal: AbortSignal | undefined) => Promise<ToolVerdict>;

type Execute = (input: unknown, options: Parameters<NonNullable<Tool["execute"]>>[1]) => unknown;

const refusal = (toolName: string, reason: string): MachineToolOutput | PatchResult =>
  toolName === PATCH_TOOL ? { status: "failed", output: reason } : { ok: false, text: reason };

export function guardTools(tools: ToolSet, guard: ToolGuard): ToolSet {
  return Object.fromEntries(Object.entries(tools).map(([toolName, definition]) => {
    const execute = definition.execute as Execute | undefined;
    if (!execute) return [toolName, definition];
    const guarded: Execute = async (input, options) => {
      const verdict = await guard({ toolName, toolCallId: options.toolCallId, input }, options.abortSignal);
      return verdict.allowed ? execute(input, options) : refusal(toolName, verdict.reason);
    };
    return [toolName, { ...definition, execute: guarded }];
  })) as ToolSet;
}
