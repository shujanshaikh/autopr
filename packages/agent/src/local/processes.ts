import type { ChildProcess } from "node:child_process";
import { createConnection } from "node:net";

import { Clock, Effect, Schema } from "effect";

import { OUTPUT_BYTES } from "../harness/guest";
import { ToolFailed, type MachineTool } from "../harness/machine-tool";
import { toolInput } from "../tool";
import { killTree, startShell } from "./command";
import type { LocalHost } from "./host";

const KEPT_LOG_CHARS = 4 * 1_048_576;
const READY_WITHIN_MS = 60_000;
const STOP_GRACE_MS = 5_000;
const NAME = /^[A-Za-z0-9_-]{1,128}$/;

interface Running {
  readonly child: ChildProcess;
  readonly command: string;
  log: string;
  dropped: number;
  ended: string | undefined;
}

const StartInput = Schema.Struct({
  name: Schema.String.annotate({ description: "A short name of letters, numbers, hyphens and underscores" }),
  command: Schema.String.annotate({ description: "The command to run" }),
  cwd: Schema.optional(Schema.String.annotate({ description: "Directory to run it in, by default the repository" })),
  port: Schema.optional(Schema.Finite.annotate({ description: "Wait until this port accepts connections" })),
});

const LogsInput = Schema.Struct({
  name: Schema.String,
  cursor: Schema.optional(Schema.String.annotate({ description: "The cursor an earlier call returned" })),
});

const StopInput = Schema.Struct({ name: Schema.String });

const accepts = (port: number) => Effect.callback<boolean>((resume) => {
  const socket = createConnection({ port, host: "localhost" });
  const settle = (open: boolean) => {
    socket.destroy();
    resume(Effect.succeed(open));
  };
  socket.setTimeout(1_000, () => settle(false));
  socket.once("connect", () => settle(true));
  socket.once("error", () => settle(false));
  return Effect.sync(() => socket.destroy());
});

export class LocalProcesses {
  private readonly running = new Map<string, Running>();

  constructor(private readonly host: LocalHost) {}

  start(name: string, command: string, cwd: string) {
    const child = startShell(this.host, command, { cwd });
    child.stdin?.end();
    const entry: Running = { child, command, log: "", dropped: 0, ended: undefined };
    const add = (chunk: string) => {
      entry.log += chunk;
      const extra = entry.log.length - KEPT_LOG_CHARS;
      if (extra <= KEPT_LOG_CHARS) return;
      entry.log = entry.log.slice(extra);
      entry.dropped += extra;
    };
    child.stdout?.setEncoding("utf8").on("data", add);
    child.stderr?.setEncoding("utf8").on("data", add);
    child.on("error", (error) => {
      entry.ended = error.message;
    });
    child.on("exit", (code, signal) => {
      entry.ended = signal ? `stopped by ${signal}` : `exited with code ${code}`;
    });
    this.running.set(name, entry);
    return entry;
  }

  get(name: string) {
    return this.running.get(name);
  }

  stop(name: string) {
    const entry = this.running.get(name);
    if (!entry) return Effect.void;
    const { child } = entry;
    this.running.delete(name);
    if (entry.ended) return Effect.void;
    return Effect.callback<void>((resume) => {
      child.once("exit", () => resume(Effect.void));
      killTree(this.host, child, "SIGTERM");
    }).pipe(Effect.timeout(STOP_GRACE_MS), Effect.catch(() => Effect.sync(() => killTree(this.host, child))));
  }

  stopAll() {
    for (const { child, ended } of this.running.values()) if (!ended) killTree(this.host, child);
    this.running.clear();
  }
}

export function localProcessTools(processes: LocalProcesses, resolve: (path?: string) => string) {
  const found = (name: string) => {
    const entry = processes.get(name);
    return entry
      ? Effect.succeed(entry)
      : Effect.fail(new ToolFailed({ message: `No background process is named ${name}. Start it with start_process.` }));
  };
  const waitForPort = Effect.fnUntraced(function* (entry: Running, name: string, port: number) {
    const giveUpAt = (yield* Clock.currentTimeMillis) + READY_WITHIN_MS;
    while (!(yield* accepts(port))) {
      if (entry.ended) return yield* new ToolFailed({ message: `${name} ${entry.ended} before port ${port} answered.\n\n${entry.log.slice(-4_000)}` });
      if ((yield* Clock.currentTimeMillis) > giveUpAt) {
        return yield* new ToolFailed({ message: `${name} is running, but port ${port} did not answer within ${READY_WITHIN_MS / 1_000} seconds.\n\n${entry.log.slice(-4_000)}` });
      }
      yield* Effect.sleep(200);
    }
  });
  const start: MachineTool<typeof StartInput.Type> = {
    name: "start_process",
    description: "Start a named background process, such as a dev server or a watcher. With port, wait until it accepts connections.",
    inputSchema: toolInput(StartInput),
    call: Effect.fnUntraced(function* ({ name, command, cwd, port }) {
      if (!NAME.test(name)) return yield* new ToolFailed({ message: "name must be 1 to 128 letters, numbers, hyphens or underscores." });
      const current = processes.get(name);
      if (current && !current.ended) return yield* new ToolFailed({ message: `${name} is already running: ${current.command}. Stop it with stop_process first.` });
      if (port !== undefined && (yield* accepts(port))) {
        return yield* new ToolFailed({ message: `Port ${port} is already in use by another program on this computer. Pick a free port.` });
      }
      const entry = processes.start(name, command, resolve(cwd));
      if (port === undefined) return `Started ${name}.`;
      yield* waitForPort(entry, name, port);
      return `Started ${name}. It answers on http://localhost:${port}.`;
    }),
  };
  const logs: MachineTool<typeof LogsInput.Type> = {
    name: "process_logs",
    description: "Read the output of a background process. Pass the returned cursor to read on from there.",
    inputSchema: toolInput(LogsInput),
    call: Effect.fnUntraced(function* ({ name, cursor }) {
      const entry = yield* found(name);
      const end = entry.dropped + entry.log.length;
      const from = Math.max(entry.dropped, Math.min(end, Number(cursor) || 0), end - OUTPUT_BYTES);
      const status = entry.ended ? `The process ${entry.ended}.` : "The process is running.";
      return [entry.log.slice(from - entry.dropped) || "(no new output)", `[${status} cursor=${end}]`].join("\n\n");
    }),
  };
  const stop: MachineTool<typeof StopInput.Type> = {
    name: "stop_process",
    description: "Stop a background process you started.",
    inputSchema: toolInput(StopInput),
    call: Effect.fnUntraced(function* ({ name }) {
      yield* found(name);
      yield* processes.stop(name);
      return `Stopped ${name}.`;
    }),
  };
  return { start, logs, stop };
}
