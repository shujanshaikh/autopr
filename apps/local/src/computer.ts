import { join } from "node:path";

import { findLocalHost, LocalProcesses, localSession, type LocalHost, type ShellMissing } from "@autopr/agent/local";
import type { SandboxSession } from "@autopr/agent/sandbox";
import { Context, Effect, Layer, Semaphore } from "effect";

const ASKS_NOBODY = { GCM_INTERACTIVE: "never", GIT_ASKPASS: "", SSH_ASKPASS_REQUIRE: "never", GH_PROMPT_DISABLED: "1" };
const OS_NAMES: Partial<Record<NodeJS.Platform, string>> = { darwin: "macOS", win32: "Windows", linux: "Linux" };

const makeComputer = Effect.fnUntraced(function* (dataDir: string) {
  const finding = yield* Semaphore.make(1);
  const processes = new Map<string, LocalProcesses>();
  let known: LocalHost | undefined;

  const host = Effect.suspend(() => known ? Effect.succeed(known) : Effect.tap(findLocalHost(), (found) => Effect.sync(() => {
    known = found;
  }))).pipe(finding.withPermits(1));

  const processesOf = (threadId: string, found: LocalHost) => {
    const running = processes.get(threadId) ?? new LocalProcesses(found);
    processes.set(threadId, running);
    return running;
  };

  const stopProcesses = (threadId: string) => Effect.sync(() => {
    processes.get(threadId)?.stopAll();
    processes.delete(threadId);
  });

  const open = (id: string, workDir: string, background = false): Effect.Effect<SandboxSession, ShellMissing> =>
    Effect.map(host, (found) => localSession({
      host: background ? { ...found, env: { ...found.env, ...ASKS_NOBODY } } : found,
      processes: processesOf(id, found),
      outputDir: join(dataDir, "output", id),
    }, { id, workDir }));

  yield* Effect.addFinalizer(() => Effect.sync(() => {
    for (const running of processes.values()) running.stopAll();
  }));
  yield* Effect.forkScoped(Effect.ignore(host));

  return { host, open, stopProcesses, os: OS_NAMES[process.platform] ?? process.platform };
});

export class Computer extends Context.Service<Computer, Effect.Success<ReturnType<typeof makeComputer>>>()("@autopr/local/Computer") {
  static readonly layer = (dataDir: string) => Layer.effect(Computer, makeComputer(dataDir));
}
