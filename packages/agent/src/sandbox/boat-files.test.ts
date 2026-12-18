import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { vi } from "vite-plus/test";

import { withBoatCredentials } from "./boat-credentials";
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
