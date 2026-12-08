import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSHandle } from "quickjs-emscripten-core";

export type CodeTool = (input: unknown, signal: AbortSignal) => Promise<unknown>;

export interface CodeOptions {
  readonly code: string;
  readonly tools: Readonly<Record<string, CodeTool>>;
  readonly globals?: Readonly<Record<string, unknown>> | undefined;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

export interface CodeResult {
  readonly value: unknown;
  readonly log: string;
}

export class CodeError extends Error {
  override readonly name = "CodeError";
  constructor(message: string, readonly log = "") {
    super(message);
  }
}

const UNINTERRUPTED_MS = 2_000;
const MEMORY_BYTES = 64 * 1_024 * 1_024;
const STACK_BYTES = 256 * 1_024;
const MAX_TOOL_CALLS = 200;
const MAX_CONCURRENT_TOOL_CALLS = 6;
const MAX_LOG_CHARS = 16_000;
const MAX_VALUE_CHARS = 64_000;
const FILE = "code.js";

const PRELUDE = `((call, log, names, globals) => {
  const tool = (name) => async (input) => JSON.parse(await call(name, JSON.stringify(input ?? {})));
  const show = (value) => typeof value === "string" ? value : value instanceof Error ? String(value) : JSON.stringify(value);
  const print = (...values) => log(values.map((value) => show(value) ?? String(value)).join(" "));
  Object.assign(globalThis, JSON.parse(globals));
  globalThis.tools = Object.freeze(Object.fromEntries(JSON.parse(names).map((name) => [name, tool(name)])));
  globalThis.console = Object.freeze({ log: print, info: print, warn: print, error: print, debug: print });
})`;

const NEVER_YIELDED = `The code ran for ${UNINTERRUPTED_MS / 1_000} seconds without waiting for a tool, so it was stopped.`;

function describeError(error: unknown) {
  if (typeof error !== "object" || error === null) return `The code threw ${String(error)}.`;
  const { name, message, stack } = error as { name?: unknown; message?: unknown; stack?: unknown };
  const line = typeof stack === "string" ? /code\.js:(\d+)/.exec(stack)?.[1] : undefined;
  return `${typeof name === "string" ? name : "Error"}: ${String(message)}${line ? ` (line ${line})` : ""}`;
}

function limited(tool: CodeTool, slots: { free: number; readonly waiting: Array<() => void> }): CodeTool {
  return async (input, signal) => {
    if (slots.free > 0) slots.free -= 1;
    else await new Promise<void>((resolve) => slots.waiting.push(resolve));
    try {
      signal.throwIfAborted();
      return await tool(input, signal);
    } finally {
      const next = slots.waiting.shift();
      if (next) next();
      else slots.free += 1;
    }
  };
}

export async function checkCode(code: string) {
  const vm = (await newQuickJSWASMModuleFromVariant(variant)).newContext();
  const compiled = vm.evalCode(`(async () => {${code}\n})`, FILE, { compileOnly: true });
  if (compiled.error) throw new CodeError(describeError(vm.dump(compiled.error)));
}

export async function runCode(options: CodeOptions): Promise<CodeResult> {
  const quickjs = await newQuickJSWASMModuleFromVariant(variant);
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(MEMORY_BYTES);
  runtime.setMaxStackSize(STACK_BYTES);
  const deadline = Date.now() + options.timeoutMs;
  let uninterruptedUntil = 0;
  let interrupted = false;
  runtime.setInterruptHandler(() => interrupted ||= Date.now() > uninterruptedUntil);
  const vm = runtime.newContext();

  const calls = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, calls.signal]) : calls.signal;
  const slots = { free: MAX_CONCURRENT_TOOL_CALLS, waiting: [] };
  let log = "";
  let settled = false;
  let inFlight = 0;
  let callCount = 0;

  return await new Promise<CodeResult>((resolve, reject) => {
    const settle = (act: () => void) => {
      if (settled) return;
      settled = true;
      uninterruptedUntil = 0;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      calls.abort();
      act();
    };
    const outOfTime = `The code did not finish within ${Math.round(options.timeoutMs / 60_000)} minutes.`;
    const fail = (message: string) => {
      const stopped = Date.now() > deadline ? outOfTime : NEVER_YIELDED;
      settle(() => reject(new CodeError(interrupted ? stopped : message, log)));
    };
    const guarded = (act: () => void) => {
      if (settled) return;
      if (Date.now() > deadline) return fail(outOfTime);
      try {
        uninterruptedUntil = Math.min(deadline, Date.now() + UNINTERRUPTED_MS);
        act();
      } catch (error) {
        fail(describeError(error));
      }
    };
    const onAbort = () => fail("The code was cancelled.");
    const timer = setTimeout(() => fail(outOfTime), options.timeoutMs);
    if (options.signal?.aborted) return onAbort();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (json: unknown) => {
      if (typeof json !== "string") return settle(() => resolve({ value: null, log }));
      if (json.length > MAX_VALUE_CHARS) return fail(`The returned value is larger than ${MAX_VALUE_CHARS} characters. Return less.`);
      const value: unknown = JSON.parse(json);
      settle(() => resolve({ value, log }));
    };

    let main: QuickJSHandle | undefined;
    const advance = () => {
      const jobs = runtime.executePendingJobs();
      if (jobs.error) return fail(describeError(vm.dump(jobs.error)));
      if (!main || settled) return;
      const state = vm.getPromiseState(main);
      if (state.type === "fulfilled") return finish(vm.dump(state.value));
      if (state.type === "rejected") return fail(describeError(vm.dump(state.error)));
      if (interrupted) return fail(NEVER_YIELDED);
      if (inFlight === 0) fail("The code is waiting for something that will never happen. Only tools can be awaited.");
    };

    guarded(() => {
      const call = vm.newFunction("call", (nameHandle, inputHandle) => {
        const deferred = vm.newPromise();
        const tool = options.tools[vm.getString(nameHandle)];
        const input = JSON.parse(vm.getString(inputHandle)) as unknown;
        callCount += 1;
        inFlight += 1;
        if (callCount > MAX_TOOL_CALLS) {
          fail(`Code can make ${MAX_TOOL_CALLS} tool calls.`);
          return deferred.handle;
        }
        const answer = (act: () => void) => {
          inFlight -= 1;
          guarded(() => {
            act();
            advance();
          });
        };
        const run = async () => {
          if (!tool) throw new Error("There is no such tool.");
          return JSON.stringify(await limited(tool, slots)(input, signal)) ?? "null";
        };
        void run().then(
          (value) => answer(() => deferred.resolve(vm.newString(value))),
          (error: unknown) => answer(() => deferred.reject(vm.newError(error instanceof Error ? error.message : String(error)))),
        );
        return deferred.handle;
      });
      const print = vm.newFunction("log", (line) => {
        log = `${log}${vm.getString(line)}\n`.slice(-MAX_LOG_CHARS);
      });
      vm.unwrapResult(vm.callFunction(
        vm.unwrapResult(vm.evalCode(PRELUDE)),
        vm.undefined,
        call,
        print,
        vm.newString(JSON.stringify(Object.keys(options.tools))),
        vm.newString(JSON.stringify(options.globals ?? {})),
      ));
      const started = vm.evalCode(`(async () => JSON.stringify(await (async () => {${options.code}\n})()))()`, FILE);
      if (started.error) return fail(describeError(vm.dump(started.error)));
      main = started.value;
      advance();
    });
  });
}
