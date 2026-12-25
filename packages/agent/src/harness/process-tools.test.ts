import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { describe, onTestFinished, vi } from "vite-plus/test";

import { bashProvider } from "../sandbox/sdk-attach";
import { hostProvider, hostSession } from "../test/host";
import { machineTools } from "./tools";

type Output = { ok: boolean; text: string };
type Executable = { execute: (input: unknown, options: unknown) => Promise<Output> };

const SERVER = `const [port, status, ...hosts] = process.argv.slice(2);
const answer = (_, response) => { response.writeHead(Number(status)); response.end(); };
setTimeout(() => hosts.forEach((host) => require("http").createServer(answer).listen(Number(port), host)), 700);
console.log("starting");`;

const PUBLIC_SIDE = "127.0.0.2";

const closed = (server: Server) => new Promise<void>((done) => {
  server.closeAllConnections();
  server.close(() => done());
});

const heldPort = Effect.acquireRelease(
  Effect.promise(() => new Promise<Server>((done) => {
    const server = createServer((_, response) => response.end("old")).listen(0, "127.0.0.1", () => done(server));
  })),
  (server) => Effect.promise(() => closed(server)),
).pipe(Effect.map((server) => (server.address() as AddressInfo).port));

const freePort = Effect.scoped(heldPort);

const machine = Effect.acquireRelease(
  Effect.promise(async () => {
    const dir = mkdtempSync(join(tmpdir(), "autopr-process-"));
    writeFileSync(join(dir, "serve.cjs"), SERVER);
    const published: number[] = [];
    const commands = { started: 0, running: 0 };
    const host = hostProvider();
    const provider = bashProvider({
      ...host,
      processRecordRoot: join(dir, "records"),
      exec: (id, input) => {
        commands.started += 1;
        commands.running += 1;
        return host.exec(id, {
          ...input,
          command: input.command.replaceAll("/tmp/autopr-port-", join(dir, "port-")),
          cwd: input.cwd === "/workspace" ? dir : input.cwd,
        }).finally(() => { commands.running -= 1; });
      },
      previewUrl: async (_id, port) => {
        published.push(port);
        return { url: `http://${PUBLIC_SIDE}:${port}` };
      },
    });
    const tools = await Effect.runPromise(machineTools(await hostSession(dir, provider))) as unknown as Record<string, Executable>;
    const call = (name: string, input: unknown, abortSignal?: AbortSignal) =>
      Effect.promise(() => tools[name]!.execute(input, { toolCallId: "call", messages: [], abortSignal }));
    return { dir, published, call, commands };
  }),
  ({ dir, call, commands }) => Effect.gen(function* () {
    yield* call("stop_process", { name: "web" });
    yield* call("stop_process", { name: "old" });
    for (let idle = 0; idle < 5; idle = commands.running ? 0 : idle + 1) yield* Effect.sleep("50 millis");
    rmSync(dir, { recursive: true, force: true });
  }),
);

const serve = (port: number, status = 200, hosts = "127.0.0.1") => ({ name: "web", command: `node serve.cjs ${port} ${status} ${hosts}`, port });

const until = (done: () => boolean) => Effect.suspend(() => Effect.sleep("20 millis")).pipe(Effect.repeat({ until: () => done() }));

describe("start_process with a port", () => {
  it.live.each([
    ["listens on IPv4 localhost only", 200, "127.0.0.1"],
    ["listens on IPv6 localhost only", 200, "::1"],
    ["answers 404 on its first page", 404, `127.0.0.1 ${PUBLIC_SIDE}`],
    ["answers everywhere", 200, `127.0.0.1 ${PUBLIC_SIDE}`],
  ] as const)("is ready when the server %s, and publishes nothing", ([, status, hosts]) => Effect.gen(function* () {
    const { call, published } = yield* machine;
    const port = yield* freePort;
    const started = yield* call("start_process", serve(port, status, hosts));
    expect(started).toMatchObject({ ok: true, text: expect.stringContaining(`ready=true status=running url=http://localhost:${port}`) });
    expect(published).toEqual([]);
  }), 20_000);

  it.live("reports the exit code and output of a command that ends before it listens", () => Effect.gen(function* () {
    const { call } = yield* machine;
    const port = yield* freePort;
    const from = performance.now();
    const started = yield* call("start_process", { name: "web", command: "echo no config; exit 3", port });
    expect(started).toMatchObject({ ok: false, text: expect.stringContaining("Exit 3. Check the last logs: no config") });
    expect(performance.now() - from).toBeLessThan(15_000);
  }), 20_000);

  it.live("does not take a server that already holds the port for the one it started", () => Effect.gen(function* () {
    const { call } = yield* machine;
    const port = yield* heldPort;
    const started = yield* call("start_process", serve(port));
    expect(started).toMatchObject({ ok: false, text: expect.stringContaining("EADDRINUSE") });
    expect(started.text).toContain("Process exited before readiness. Exit 1.");
  }), 20_000);

  it.live("is ready when the command replaces the server that held the port", () => Effect.gen(function* () {
    const { call } = yield* machine;
    const port = yield* freePort;
    expect(yield* call("start_process", { ...serve(port), name: "old" })).toMatchObject({ ok: true });
    const replaced = yield* call("start_process", { ...serve(port), command: `kill -- -$(cat records/old/pid); sleep 0.3; node serve.cjs ${port} 200 127.0.0.1` });
    expect(replaced).toMatchObject({ ok: true, text: expect.stringContaining("ready=true") });
  }), 30_000);

  it.live("gives up after 30 seconds on a server that never listens, and leaves it running", () => Effect.gen(function* () {
    const { call, commands } = yield* machine;
    const port = yield* freePort;
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
    const start = yield* Effect.forkChild(call("start_process", { name: "web", command: "echo waiting; sleep 300", port }));
    yield* until(() => commands.started >= 8);
    vi.setSystemTime(Date.now() + 25_000);
    const asked = commands.started;
    yield* until(() => commands.started >= asked + 2);
    vi.setSystemTime(Date.now() + 5_000);
    const started = yield* Fiber.join(start);
    expect(started).toMatchObject({ ok: false, text: expect.stringContaining("still running but readiness timed out") });
    expect(started.text).toContain("waiting");
    expect((yield* call("start_process", { name: "web", command: "true" })).text).toContain("Process web is already running");
  }), 30_000);

  it.live("stops waiting when the turn is stopped", () => Effect.gen(function* () {
    const { call, commands } = yield* machine;
    const port = yield* freePort;
    const stop = new AbortController();
    const pending = call("start_process", { name: "web", command: "sleep 300", port }, stop.signal).pipe(Effect.exit, Effect.runPromise);
    yield* until(() => commands.started >= 8);
    const from = performance.now();
    stop.abort();
    expect((yield* Effect.promise(() => pending))._tag).toBe("Failure");
    expect(performance.now() - from).toBeLessThan(1_000);
  }), 30_000);

  it.live("keeps logs, their cursor, stop and a second start under the same name", () => Effect.gen(function* () {
    const { call } = yield* machine;
    const port = yield* freePort;
    expect(yield* call("start_process", serve(port))).toMatchObject({ ok: true });
    expect(yield* call("start_process", serve(port))).toMatchObject({ ok: false, text: expect.stringContaining("Process web is already running") });
    const logs = yield* call("process_logs", { name: "web" });
    expect(logs.text).toBe("cursor=9 more=false\nstarting");
    expect((yield* call("process_logs", { name: "web", cursor: "9" })).text).toBe("cursor=9 more=false");
    expect(yield* call("stop_process", { name: "web" })).toMatchObject({ ok: true, text: "Process stopped." });
    expect(yield* call("start_process", serve(port))).toMatchObject({ ok: true, text: expect.stringContaining("ready=true") });
  }), 30_000);
});
