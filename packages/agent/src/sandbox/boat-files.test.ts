import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Option } from "effect";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { vi } from "vite-plus/test";

import { withBoatCredentials } from "./boat-credentials";
import { readSandboxEnvironmentRevision, sandboxEnvironmentScript } from "./environment";
import type { SandboxSession } from "./handle";
import { sdkCall } from "./sdk-attach";
import { Sandboxes } from "./sandboxes";

const boatServer = Effect.acquireRelease(
  Effect.promise(async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "", "http://boat.test");
      requests.push(`${request.method} ${url.pathname}`);
      const path = url.searchParams.get("path") ?? "";
      const [status, code] = /^\/(\d+)\/(\w+)$/.exec(path)?.slice(1) ?? ["200"];
      response.writeHead(Number(status), { "content-type": "application/json" });
      response.end(JSON.stringify(status === "200"
        ? { ok: true, encoding: url.searchParams.get("encoding"), content: Buffer.from([0, 255, 10]).toString("base64") }
        : { ok: false, status: Number(status), code, message: code, error: { code, message: code, status: Number(status) } }));
    });
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    vi.stubEnv("BOAT_API_BASE", `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`);
    return { server, requests };
  }),
  ({ server }) => Effect.sync(() => {
    vi.unstubAllEnvs();
    server.close();
  }),
);

const readFile = (path: string) => Sandboxes.use((sandboxes) => sandboxes.readFile("bx_23456789", path)).pipe(
  withBoatCredentials(Effect.succeed(Option.some({ accessToken: "token", expiresAt: Number.MAX_SAFE_INTEGER }))),
  Effect.provide(Sandboxes.layer),
);

describe("reading a file through Boat's API", () => {
  it.live("returns the exact bytes in one request", () => Effect.gen(function* () {
    const { requests } = yield* boatServer;
    assert.deepStrictEqual([...yield* readFile("/home/user/widget/logo.png")], [0, 255, 10]);
    assert.deepStrictEqual(requests, ["GET /api/v1/sandboxes/bx_23456789/files"]);
  }).pipe(Effect.scoped));

  it.live("tells a sleeping machine, a missing file and a file over the limit apart", () => Effect.gen(function* () {
    yield* boatServer;
    const reason = (path: string) => Effect.map(Effect.flip(readFile(path)), (error) => error.reason._tag);
    assert.strictEqual(yield* reason("/409/machine_not_running"), "SandboxRuntimeNotStartedError");
    assert.strictEqual(yield* reason("/404/not_found"), "SandboxFileNotFound");
    assert.strictEqual(yield* reason("/400/invalid_path"), "SandboxFileNotFound");
    assert.strictEqual(yield* reason("/413/file_too_large"), "SandboxFileTooLarge");
    assert.strictEqual(yield* reason("/403/api_key_action_forbidden"), "SandboxProviderFailure");
  }).pipe(Effect.scoped));
});

type Answer = { status: number; body: unknown };

const refusal = (status: number, code: string): Answer => ({ status, body: { ok: false, status, code, message: code, error: { code, message: code, status } } });
const wholeFile = (data: Uint8Array, changes: object = {}): Answer => ({
  status: 200,
  body: { ok: true, type: "file.read", encoding: "base64", size: data.length, content: Buffer.from(data).toString("base64"), ...changes },
});

const FILE = "/home/user/widget/after.png";
const picture = (bytes: number, seed = 0) => Uint8Array.from({ length: bytes }, (_, index) => (index * 31 + (index >> 8) + seed) % 256);
const pieces = (count: number) => Array.from({ length: count }, () => "piece");

const machine = Effect.acquireRelease(
  Effect.promise(async () => {
    const files = new Map<string, Uint8Array>();
    const boat = {
      files,
      requests: [] as string[],
      deleted: false,
      answer: (data: Uint8Array): Answer | Promise<Answer> => wholeFile(data),
      served: () => {},
    };
    const runCommand = (command: string): Answer => {
      const script = command.replaceAll("'\\''", "'");
      const [path = "", offset, length] = script.slice(script.lastIndexOf("}'") + 2).match(/[^' ]+/g) ?? [];
      const data = files.get(path);
      if (!data) return { status: 200, body: { stdout: "", stderr: "", exitCode: 44 } };
      const start = Number(offset ?? 0);
      const piece = Buffer.from(data.subarray(start, start + Number(length ?? 16_384))).toString("base64");
      return { status: 200, body: { stdout: offset === undefined ? `${data.length}\n${piece}` : piece, stderr: "", exitCode: 0 } };
    };
    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "", "http://boat.test");
      const path = url.pathname.replace("/api/v1/sandboxes/bx_23456789", "");
      let body = "";
      for await (const chunk of request) body += chunk;
      const kind = path === "/files" ? "whole" : path === "/commands" ? "piece" : "machine";
      boat.requests.push(kind);
      const data = files.get(url.searchParams.get("path") ?? "");
      const answer = boat.deleted ? refusal(404, "sandbox_not_found")
        : kind === "whole" ? data ? await boat.answer(data) : refusal(404, "not_found")
        : kind === "piece" ? runCommand((JSON.parse(body) as { command: string }).command)
        : { status: 200, body: { sandbox: { id: "bx_23456789", state: "running", createdAt: "2026-12-25T00:00:00Z" } } };
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(JSON.stringify(answer.body));
      boat.served();
    });
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    vi.stubEnv("BOAT_API_BASE", `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`);
    return { server, boat };
  }),
  ({ server }) => Effect.sync(() => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    server.close();
  }),
).pipe(Effect.map(({ boat }) => boat));

const onMachine = <A, E>(use: (boat: Effect.Success<typeof machine>, session: SandboxSession) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const boat = yield* machine;
    const session = yield* Sandboxes.use((sandboxes) => sandboxes.session({ sandboxId: "bx_23456789", workDir: "/home/user/widget" }));
    boat.requests.length = 0;
    return yield* use(boat, session);
  }).pipe(
    withBoatCredentials(Effect.succeed(Option.some({ accessToken: "token", expiresAt: Number.MAX_SAFE_INTEGER }))),
    Effect.provide(Sandboxes.layer),
    Effect.scoped,
  );

const readBytes = ({ sdk, sandbox }: SandboxSession, path = FILE) => sdkCall(sandbox.id, () => sdk.files.read(path, { as: "bytes" }));
const sameBytes = (actual: Uint8Array, expected: Uint8Array) => assert.strictEqual(Buffer.compare(actual, expected), 0);

describe("reading a file on the machine", () => {
  it.live("takes a large file in two requests with the same bytes", () => onMachine((boat, session) => Effect.gen(function* () {
    for (const size of [16_384, 16_385, 150_000, 300_000, 1_000_000]) {
      boat.files.set(FILE, picture(size));
      boat.requests.length = 0;
      sameBytes(yield* readBytes(session), picture(size));
      assert.deepStrictEqual(boat.requests, ["piece", "whole"]);
    }
    const text = "naïve ✓\n".repeat(20_000);
    boat.files.set(FILE, Buffer.from(text));
    assert.strictEqual(yield* sdkCall("bx_23456789", () => session.sdk.files.read(FILE)), text);
  })));

  it.live("keeps small, missing and outside files on the requests they had", () => onMachine((boat, session) => Effect.gen(function* () {
    for (const size of [0, 5_000, 16_383]) {
      boat.files.set(FILE, picture(size));
      sameBytes(yield* readBytes(session), picture(size));
    }
    assert.deepStrictEqual(boat.requests, pieces(3));

    boat.requests.length = 0;
    const missing = yield* Effect.flip(readBytes(session, "/home/user/widget/none.png"));
    assert.include(missing.message, "File does not exist");
    assert.deepStrictEqual(boat.requests, pieces(1));

    boat.requests.length = 0;
    boat.files.set("/opt/large", picture(40_000));
    sameBytes(yield* readBytes(session, "/opt/large"), picture(40_000));
    assert.deepStrictEqual(boat.requests, pieces(3));
  })));

  it.live("never asks for the saved variables as a file, whatever their size", () => onMachine((boat, session) => Effect.gen(function* () {
    assert.strictEqual(yield* readSandboxEnvironmentRevision(session), 0);
    assert.deepStrictEqual(boat.requests, pieces(1));

    const values = { TOKEN: "x".repeat(40_000) };
    boat.files.set("/home/user/.autopr/env", Buffer.from(sandboxEnvironmentScript(values, 7)));
    boat.files.set("/home/user/.autopr/env.json", Buffer.from(JSON.stringify(values)));
    assert.strictEqual(yield* readSandboxEnvironmentRevision(session), 7);
    yield* readBytes(session, "/home/user/widget/../.autopr/env");
    yield* readBytes(session, "/home/user//.autopr/env.json");
    assert.notInclude(boat.requests, "whole");
  })));

  const data = picture(150_000);
  const encoded = Buffer.from(data).toString("base64");
  const unusable: Record<string, Answer> = {
    "a wrong size": wholeFile(data, { size: data.length + 1 }),
    "no size": wholeFile(data, { size: undefined }),
    "a cut answer": wholeFile(data, { content: Buffer.from(data.subarray(0, 100_000)).toString("base64") }),
    "a wrong encoding": wholeFile(data, { encoding: "utf8" }),
    "text in place of base64": wholeFile(data, { encoding: "utf8", content: Buffer.from(data).toString("utf8") }),
    "malformed base64": wholeFile(data, { content: `${encoded.slice(0, 80)}!${encoded.slice(81)}` }),
    "malformed base64 of the right length": wholeFile(data, { content: `${encoded.slice(0, 80)}!A${encoded.slice(81)}` }),
    "a 400": refusal(400, "invalid_path"),
    "a 404": refusal(404, "not_found"),
    "a 413": refusal(413, "file_too_large"),
    "a 503": refusal(503, "unavailable"),
  };
  for (const [name, answer] of Object.entries(unusable)) {
    it.live(`reads the file in pieces after ${name}`, () => onMachine((boat, session) => Effect.gen(function* () {
      boat.files.set(FILE, data);
      boat.answer = () => answer;
      sameBytes(yield* readBytes(session), data);
      assert.deepStrictEqual(boat.requests.filter((kind) => kind === "piece"), pieces(11));
    })));
  }

  it.live("returns only the new file when it changes after the first piece", () => onMachine((boat, session) => Effect.gen(function* () {
    for (const size of [150_000, 90_000, 200_000, 100]) {
      boat.files.set(FILE, picture(150_000));
      boat.served = () => boat.files.set(FILE, picture(size, 7));
      sameBytes(yield* readBytes(session), picture(size, 7));
    }
    boat.files.set(FILE, picture(150_000));
    boat.served = () => boat.files.delete(FILE);
    assert.include((yield* Effect.flip(readBytes(session))).message, "File does not exist");
  })));

  it.live("reports a deleted machine as deleted, before and after the first piece", () => onMachine((boat, session) => Effect.gen(function* () {
    boat.files.set(FILE, data);
    boat.served = () => { boat.deleted = true; };
    assert.strictEqual((yield* Effect.flip(readBytes(session))).reason._tag, "SandboxNotFound");
    assert.deepStrictEqual(boat.requests, ["piece", "whole", "piece"]);
    assert.strictEqual((yield* Effect.flip(readBytes(session))).reason._tag, "SandboxNotFound");
  })));

  it.live("stops when the read is interrupted", () => onMachine((boat, session) => Effect.gen(function* () {
    const asked = yield* Deferred.make<void>();
    const release = Promise.withResolvers<Answer>();
    boat.files.set(FILE, data);
    boat.answer = () => {
      Deferred.doneUnsafe(asked, Effect.void);
      return release.promise;
    };
    const reading = yield* Effect.forkChild(readBytes(session));
    yield* Deferred.await(asked);
    yield* Fiber.interrupt(reading);
    const answered = new Promise<void>((resolve) => { boat.served = () => resolve(); });
    release.resolve(wholeFile(data));
    yield* Effect.promise(() => answered);
    yield* Effect.sleep("50 millis");
    assert.deepStrictEqual(boat.requests, ["piece", "whole"]);
  })));
});
