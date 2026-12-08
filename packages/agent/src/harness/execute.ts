import { parseSandboxToolText } from "@autopr/shared/sandbox-tool-parts";
import { asSchema, jsonSchema, tool, type ToolSet } from "ai";

import type { SandboxSession } from "../sandbox/handle";
import { CodeError, runCode, type CodeTool } from "./code-mode";
import { PATCH_TOOL } from "./patch";
import { RUN_TIMEOUT_MINUTES } from "./system-prompt";
import { machineTools, READ_ONLY_TOOLS } from "./tools";

export const EXECUTE_TOOL = "execute";

const DIRECT_ONLY = new Set([EXECUTE_TOOL, "sub-agent", "edit_file", "write_file", PATCH_TOOL]);

const MODEL_HINT = /\n*Command exited with status -?\d+\. Inspect the output and correct the command before retrying\.$/;

export interface CodeOnlyTool {
  readonly description: string;
  readonly call: CodeTool;
}

type Definition = ToolSet[string];

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === "object" && value !== null && Symbol.asyncIterator in value;

async function callTool(definition: Definition, input: unknown, signal: AbortSignal): Promise<unknown> {
  const checked = await asSchema(definition.inputSchema).validate?.(input);
  if (checked && !checked.success) throw checked.error;
  const returned: unknown = await definition.execute?.(checked ? checked.value : input, {
    toolCallId: EXECUTE_TOOL,
    messages: [],
    abortSignal: signal,
    context: {},
  });
  let output = returned;
  if (isAsyncIterable(returned)) for await (const part of returned) output = part;
  const result = parseSandboxToolText(output);
  if (!result) return output;
  if (result.exitCode !== undefined) return { exitCode: result.exitCode, output: result.body.replace(MODEL_HINT, "") };
  if (!result.ok) throw new Error(result.body);
  return { output: result.body };
}

export function codeTools(tools: ToolSet): Record<string, CodeTool> {
  return Object.fromEntries(Object.entries(tools).flatMap(([name, definition]) =>
    DIRECT_ONLY.has(name) || !definition.execute ? [] : [[name, (input, signal) => callTool(definition, input, signal)] satisfies [string, CodeTool]]));
}

export function machineCodeTools(open: (signal: AbortSignal) => Promise<SandboxSession>): Record<string, CodeTool> {
  return Object.fromEntries(READ_ONLY_TOOLS.map((name): [string, CodeTool] => [name, async (input, signal) => {
    const definition = machineTools(await open(signal), "read")[name];
    if (!definition) throw new Error(`${name} is not available.`);
    return await callTool(definition, input, signal);
  }]));
}

const description = (names: readonly string[], codeOnly: Readonly<Record<string, CodeOnlyTool>>) => [
  "Run JavaScript that calls your tools. Use it to make several calls in one step, loop over or filter their results, and return only what matters.",
  "The code is the body of an async function, so return a value to see it; console.log is shown too. It runs in a sandbox with no network, files, imports or timers, and nothing carries over between calls. Await every call, and use Promise.all for independent ones.",
  `await tools.<name>(input) takes the same input as the direct tool: ${names.join(", ")}. run returns { exitCode, output } and the other machine tools return { output }; the rest return text. A call that fails throws.`,
  ...(Object.keys(codeOnly).length > 0
    ? ["Only here:", ...Object.entries(codeOnly).map(([name, { description: text }]) => `- await tools.${name}(input): ${text}`)]
    : []),
].join("\n");

const shown = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value, null, 1);

export function executeTool(tools: ToolSet, codeOnly: Readonly<Record<string, CodeOnlyTool>> = {}): ToolSet {
  const own = codeTools(tools);
  const all: Record<string, CodeTool> = { ...own, ...Object.fromEntries(Object.entries(codeOnly).map(([name, { call }]) => [name, call])) };
  return {
    [EXECUTE_TOOL]: tool({
      description: description(Object.keys(own), codeOnly),
      inputSchema: jsonSchema<{ code: string }>({
        type: "object",
        properties: { code: { type: "string", description: "The JavaScript to run." } },
        required: ["code"],
        additionalProperties: false,
      }),
      execute: async ({ code }, { abortSignal }) => {
        try {
          const { value, log } = await runCode({
            code,
            tools: all,
            globals: { state: null, now: Date.now(), runs: 0 },
            timeoutMs: RUN_TIMEOUT_MINUTES * 60_000,
            signal: abortSignal,
          });
          return [value === null ? "The code returned nothing." : shown(value), log && `Log:\n${log}`].filter(Boolean).join("\n\n");
        } catch (error) {
          if (error instanceof CodeError && error.log) throw new CodeError(`${error.message}\n\nLog:\n${error.log}`, error.log);
          throw error;
        }
      },
    }),
  };
}
