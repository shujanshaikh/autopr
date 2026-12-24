import { createInterface } from "node:readline";

import { Effect, Logger, ManagedRuntime, References, Schema } from "effect";

import { localLayer } from "./layer";
import { makeServer, type Reply } from "./server";

const Start = Schema.fromJsonString(Schema.Struct({ dataDir: Schema.String, worktreesDir: Schema.optional(Schema.String) }));

let listening = true;

const say = (message: Reply | { readonly ready: true }) => {
  if (listening) process.stdout.write(`${JSON.stringify(message)}\n`);
};

console.log = console.error;
console.info = console.error;
console.warn = console.error;
Object.assign(globalThis, { AI_SDK_LOG_WARNINGS: false });
process.stdout.on("error", () => {
  listening = false;
});
for (const signal of ["SIGINT", "SIGHUP"] as const) process.on(signal, () => {});

const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })[Symbol.asyncIterator]();

const readLine = Effect.promise(() => lines.next());

const first = await Effect.runPromise(readLine);
if (first.done) process.exit(0);
const folders = Schema.decodeUnknownSync(Start)(first.value);
const runtime = ManagedRuntime.make(localLayer(folders));

await runtime.runPromise(Effect.gen(function* () {
  const server = yield* makeServer(say);
  say({ ready: true });
  while (true) {
    const line = yield* readLine;
    if (line.done) return;
    if (line.value.trim()) yield* server.handle(line.value);
  }
}).pipe(Effect.scoped, Effect.provide(Logger.layer([Logger.consolePretty()])), Effect.provideService(References.MinimumLogLevel, "Warn"))).catch((error: unknown) => {
  console.error("Autopr's local agent stopped:", error);
  process.exitCode = 1;
});
await runtime.dispose();
process.exit();
