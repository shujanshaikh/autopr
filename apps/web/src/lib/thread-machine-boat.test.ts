import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@trigger.dev/sdk", () => ({ idempotencyKeys: {}, tasks: {} }));

import { SandboxLayer, withBoatCredentials } from "@autopr/agent/sandbox";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { describe, expect, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect, Layer, Option } from "effect";
import { HttpServerRequest } from "effect/http";

import { ConvexServer } from "./convex-server";
import { GithubApi } from "./github-api";
import { GithubAccount } from "./github-oauth-server";
import { prepareThreadMachine } from "./thread-machine-server";
import { WorkOSSession } from "./workos-session";
import { fakeWorkOSLayer } from "./workos-vault-store.fake";

const RESERVE = "threads:reserveThreadSandbox";
const PROVISION = "projectActions:provisionThreadMachine";
const WAKE = ["GET /sandboxes/bx", "PATCH /sandboxes/bx"];
const READ_REVISION = "POST /sandboxes/bx/commands";

const thread = {
  threadId: "thread-1", projectId: "project-1", worktreeStatus: "ready", baseBranch: "main", featureBranch: "autopr/fix",
  sandboxId: "bx", worktreePath: "/home/user/widget", headSha: "abc",
} as Doc<"threads">;

const refuse = (status: number, code: string) => Response.json({ error: { code, message: code, status } }, { status });

function boat(options: { state?: string; installed?: number; refuse?: (request: string) => Response | undefined } = {}) {
  let state = options.state ?? "ready";
  return (request: string) => {
    const refused = options.refuse?.(request);
    if (refused) return refused;
    if (request === READ_REVISION) {
      const file = `AUTOPR_ENV_REVISION=${options.installed}\n`;
      return Response.json(options.installed === undefined
        ? { stdout: "", stderr: "", exitCode: 44 }
        : { stdout: `${file.length}\n${Buffer.from(file).toString("base64")}`, stderr: "", exitCode: 0 });
    }
    if (request.endsWith("/resume")) state = "ready";
    return Response.json({ sandbox: { id: "bx", state, createdAt: "2026-11-28T00:00:00Z" } });
  };
}

const send = Effect.fnUntraced(function* (respond: (request: string) => Response, projectRevision = 0) {
  const log: string[] = [];
  const project = { projectId: "project-1", defaultBranch: "main", sandboxEnvironmentRevision: projectRevision } as Doc<"projects">;
  const call = (ref: FunctionReference<"query" | "mutation" | "action">) => Effect.gen(function* () {
    const name = getFunctionName(ref);
    if (name === "threads:get") return thread;
    if (name === "projects:get") return project;
    yield* Effect.sleep("20 millis");
    log.push(name);
    return name === PROVISION ? { status: "provisioning" } : null;
  });
  const layer = Layer.mergeAll(
    Layer.succeed(ConvexServer, { query: call, mutation: call, action: call } as unknown as ConvexServer["Service"]),
    SandboxLayer,
    fakeWorkOSLayer,
    Layer.mock(GithubAccount)({}),
    Layer.mock(GithubApi)({}),
    WorkOSSession.layerTest(Option.some({ user: { id: "owner" } } as never)),
    Layer.succeed(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request("http://autopr.test/"))),
  );
  yield* Effect.acquireRelease(
    Effect.sync(() => vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const { pathname } = new URL(input instanceof Request ? input.url : input.toString());
      const request = `${init?.method ?? "GET"} ${pathname.replace("/api/v1", "")}`;
      log.push(request);
      return respond(request);
    })),
    (fetch) => Effect.sync(() => fetch.mockRestore()),
  );
  const outcome = yield* prepareThreadMachine(project, thread).pipe(
    withBoatCredentials(Effect.succeed(Option.some({ accessToken: "token", expiresAt: Number.MAX_SAFE_INTEGER }))),
    Effect.provide(layer),
    Effect.match({ onSuccess: () => "ready", onFailure: (error) => "code" in error ? error.code : String(error) }),
  );
  return { log, outcome };
}, Effect.scoped);

describe("a message to a ready machine, through the real Sandbox SDK", () => {
  it.live("reserves the thread before it touches Boat, then asks Boat three things", () => Effect.gen(function* () {
    const expected = { outcome: "ready", log: [RESERVE, ...WAKE, READ_REVISION, RESERVE] };
    expect(yield* send(boat())).toEqual(expected);
    expect(yield* send(boat({ installed: 5 }), 5)).toEqual(expected);
  }));

  it.live("wakes a stopped machine", () => Effect.gen(function* () {
    const { log, outcome } = yield* send(boat({ state: "archived" }));
    expect(outcome).toBe("ready");
    expect(log.slice(0, 3)).toEqual([RESERVE, "GET /sandboxes/bx", "POST /sandboxes/bx/resume"]);
    expect(log).not.toContain(PROVISION);
  }));

  it.live.each<[string, Parameters<typeof boat>[0], number?]>([
    ["is deleted", { refuse: () => refuse(404, "sandbox_not_found") }],
    ["is deleted between the read and the wake", { refuse: (request) => request.startsWith("PATCH") ? refuse(404, "sandbox_not_found") : undefined }],
    ["is deleted before its variables are checked", { refuse: (request) => request === READ_REVISION ? refuse(404, "sandbox_not_found") : undefined }],
    ["failed and cannot be resumed", { state: "error", refuse: (request) => request.endsWith("/resume") ? refuse(409, "resume_failed") : undefined }],
    ["has an expired disk", { state: "archived", refuse: (request) => request.endsWith("/resume") ? refuse(409, "snapshot_data_expired") : undefined }],
    ["holds an older revision of the variables", { installed: 4 }, 5],
    ["holds no variables yet", {}, 5],
    ["cannot be reached during a Boat outage", { refuse: () => refuse(503, "service_unavailable") }],
  ])("leaves a machine that %s to the provisioning action, and creates none itself", ([, options, revision]) => Effect.gen(function* () {
    const { log, outcome } = yield* send(boat(options), revision);
    expect(outcome).toBe("THREAD_MACHINE_PREPARING");
    expect(log.filter((entry) => entry === PROVISION)).toHaveLength(1);
    expect(log.filter((entry) => entry === "POST /sandboxes" || entry.endsWith("/fork"))).toEqual([]);
  }));
});
