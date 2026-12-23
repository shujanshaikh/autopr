import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelCatalog } from "@autopr/backend/convex/lib/agentModels";
import { Effect, ManagedRuntime, Scope } from "effect";

import { localLayer } from "../layer";
import { makeServer, type Reply } from "../server";

export const CATALOG: ModelCatalog = {
  anthropic: { defaultModel: "claude-test", utilityModel: "claude-test", models: [{ id: "claude-test", label: "Test", reasoningEfforts: [] }] },
  openai: { models: [] },
};

export function folder() {
  return realpathSync(mkdtempSync(join(tmpdir(), "autopr-local-")));
}

export const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

export function repository() {
  const path = folder();
  gitIn(path, "init", "-q", "-b", "main");
  gitIn(path, "config", "user.name", "Ada");
  gitIn(path, "config", "user.email", "ada@example.com");
  gitIn(path, "config", "commit.gpgsign", "false");
  writeFileSync(join(path, "readme.md"), "Hello\n");
  gitIn(path, "add", ".");
  gitIn(path, "commit", "-q", "-m", "First");
  return path;
}

export async function connect(dataDir = folder()) {
  writeFileSync(join(dataDir, "models.json"), JSON.stringify(CATALOG));
  const worktreesDir = folder();
  const runtime = ManagedRuntime.make(localLayer({ dataDir, worktreesDir }));
  const answers = new Map<number, (reply: Reply) => void>();
  const followers = new Map<number, (reply: Reply) => void>();
  const receive = (reply: Reply) => {
    if ("id" in reply) answers.get(reply.id)?.(reply);
    else followers.get(reply.sub)?.(reply);
  };
  const scope = await runtime.runPromise(Scope.make());
  const server = await runtime.runPromise(makeServer(receive).pipe(Effect.provideService(Scope.Scope, scope)));
  let next = 0;
  const send = (message: object) => runtime.runPromise(server.handle(JSON.stringify(message)));
  const ask = async <T>(message: object) => {
    const id = next += 1;
    const answered = new Promise<Reply>((resolve) => answers.set(id, resolve));
    await send({ id, ...message });
    const reply = await answered;
    if ("error" in reply) throw new Error(reply.error);
    return ("ok" in reply ? reply.ok : undefined) as T;
  };
  const until = async <T>(message: (sub: number) => object, matches: (reply: Reply) => T | undefined) => {
    const sub = next += 1;
    const found = await new Promise<T>((resolve) => {
      followers.set(sub, (reply) => {
        const match = matches(reply);
        if (match !== undefined) resolve(match);
      });
      void send(message(sub));
    });
    followers.delete(sub);
    await send({ stop: sub });
    return found;
  };
  return {
    dataDir,
    worktreesDir,
    call: <T = unknown>(call: string, args: object = {}) => ask<T>({ call, args }),
    http: <T = unknown>(http: string, path: string, body?: object) => ask<T>({ http, path, body }),
    wait: <T>(name: string, args: object, matches: (value: T) => boolean) =>
      until<T>((follow) => ({ follow, name, args }), (reply) => "value" in reply && matches(reply.value as T) ? reply.value as T : undefined),
    chunks: async (threadId: string, runId: string) => {
      const all: { type: string }[] = [];
      await until((run) => ({ run, threadId, runId }), (reply) => {
        if (!("chunks" in reply)) return undefined;
        all.push(...reply.chunks as { type: string }[]);
        return reply.ended || undefined;
      });
      return all;
    },
    close: () => runtime.dispose(),
  };
}

export const forget = (...paths: string[]) => {
  for (const path of paths) rmSync(path, { recursive: true, force: true });
};
