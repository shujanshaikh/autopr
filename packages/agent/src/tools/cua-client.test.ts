import { assert, describe, expect, it } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Effect, Fiber, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import type { SandboxDesktop } from "../sandbox/handle";
import { advance, fakeHandle, fakeSession, flush, sandboxesWithSession } from "../test/sandboxes";
import { cuaBootstrapCommand, CuaGateway, parseCuaCommandResponse } from "./cua-client";

const REQUIRED_COMMANDS = [
  "version", "open", "get_current_window_id", "get_application_windows", "get_window_name", "get_window_size",
  "get_window_position", "activate_window", "maximize_window", "move_cursor", "left_click", "middle_click", "right_click",
  "double_click", "drag", "scroll_direction", "type_text", "press_key",
  "hotkey", "screenshot", "get_cursor_position", "get_screen_size", "copy_to_clipboard", "set_clipboard",
];
const CURSOR_COMMANDS = ["get_agent_cursor_state"];
const sandboxOptions = { provider: "daytona" as const, workDir: "/home/daytona" };

describe("CUA gateway response parsing", () => {
  it("generates a syntactically valid image-launcher bootstrap script", () => {
    const result = spawnSync("bash", ["-n"], { encoding: "utf8", input: cuaBootstrapCommand() });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("ships a syntactically valid gateway and launcher", () => {
    const infra = (name: string) => new URL(`../../../../infra/daytona/autopr/${name}`, import.meta.url);
    const pythonSyntax = spawnSync("python3", ["-c", "compile(__import__('sys').stdin.read(), 'cua_gateway.py', 'exec')"], {
      encoding: "utf8",
      input: readFileSync(infra("cua_gateway.py"), "utf8"),
    });
    expect(pythonSyntax.stderr).toBe("");
    expect(pythonSyntax.status).toBe(0);
    const launcherSyntax = spawnSync("bash", ["-n"], { encoding: "utf8", input: readFileSync(infra("autopr-cua-gateway"), "utf8") });
    expect(launcherSyntax.stderr).toBe("");
    expect(launcherSyntax.status).toBe(0);
  });

  it.effect("parses gateway JSON and legacy SSE during snapshot rollout", () => Effect.gen(function* () {
    expect(yield* parseCuaCommandResponse('{"success":true,"size":{"width":1920,"height":1080}}'))
      .toMatchObject({ success: true, size: { width: 1920, height: 1080 } });
    expect(yield* parseCuaCommandResponse(': keep-alive\ndata: {"success":true,"size":{"width":1920,"height":1080}}\n\n'))
      .toEqual({ success: true, size: { width: 1920, height: 1080 } });
  }));

  it.effect("surfaces CUA command failures", () => Effect.gen(function* () {
    const error = yield* Effect.flip(parseCuaCommandResponse('{"success":false,"error":"X11 display is unavailable"}'));
    assert.strictEqual(error.message, "CUA gateway command failed: X11 display is unavailable");
  }));

  it.effect("rejects malformed and missing command payloads", () => Effect.gen(function* () {
    expect((yield* Effect.flip(parseCuaCommandResponse("not-json"))).message)
      .toContain("CUA gateway returned no JSON command result");
    expect((yield* Effect.flip(parseCuaCommandResponse("data: not-json\n\n"))).message)
      .toContain("CUA gateway returned invalid JSON");
  }));
});

const urlOf = (input: string | URL | Request) => typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

type FetchHandler = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** A gateway client on `fetch`, for a sandbox whose commands run through `run`. */
function gateway(fetch: FetchHandler, options: {
  sandboxId?: string;
  previewUrl?: SandboxDesktop["previewUrl"];
  run?: ReturnType<typeof vi.fn>;
} = {}) {
  const previewUrl = options.previewUrl ?? vi.fn(() => Effect.succeed("https://cua.test/token/"));
  const run = options.run ?? vi.fn(async () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "", output: "" }));
  const desktop = { previewUrl } as unknown as SandboxDesktop;
  const session = fakeSession({ run } as never, {
    workDir: "/home/daytona",
    handle: fakeHandle({ id: options.sandboxId ?? `sandbox-${Math.random()}`, desktop }),
  });
  const layer = CuaGateway.layer.pipe(
    Layer.provide(sandboxesWithSession(session)),
    Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, vi.fn(fetch) as unknown as typeof globalThis.fetch)),
  );
  return {
    run,
    previewUrl,
    layer,
    client: CuaGateway.use((cua) => cua.client({ ...sandboxOptions, sandboxId: session.sandbox.id })),
  };
}

/** A gateway that lists `commands` and answers each command with `reply`. */
function gatewayServer(commands: string[], reply: (command: string, params?: Record<string, unknown>) => Response | undefined) {
  const sent: string[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(urlOf(input)).pathname;
    if (path.endsWith("/status")) return Response.json({ status: "ok", os_type: "linux" });
    if (path.endsWith("/commands")) {
      return Response.json({ commands: Object.fromEntries(commands.map((name) => [name, { params: [] }])) });
    }
    const body = typeof init?.body === "string"
      ? JSON.parse(init.body) as { command?: string; params?: Record<string, unknown> }
      : init?.body instanceof Uint8Array
        ? JSON.parse(new TextDecoder().decode(init.body)) as { command?: string; params?: Record<string, unknown> }
        : {};
    const command = body.command ?? "";
    sent.push(command);
    return reply(command, body.params)
      ?? (command === "version" ? Response.json({ success: true, package: "autopr-cua-gateway" }) : undefined)
      ?? (command === "get_screen_size" ? new Response('data: {"success":true,"size":{"width":1920,"height":1080}}\n\n') : undefined)
      ?? new Response('data: {"success":true}\n\n');
  };
  return { fetch, sent };
}

describe("CUA client", () => {
  it.effect("fails closed on Driver refusals while preserving suspected no-op evidence", () => {
    const responses = [
      new Response('data: {"success":true,"effect":"refused","text":"permission denied"}\n\n'),
      new Response('data: {"success":true,"effect":"suspected_noop","verified":false}\n\n'),
    ];
    const cua = gateway(async () => responses.shift()!);
    return Effect.gen(function* () {
      const client = yield* cua.client;
      const refused = yield* Effect.flip(client.command("left_click", { x: 1, y: 2 }));
      assert.strictEqual(refused.message, "CUA command left_click was refused: permission denied");
      expect(yield* client.command("left_click", { x: 1, y: 2 })).toMatchObject({ effect: "suspected_noop", verified: false });
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("refreshes the signed URL and retries one safe CUA observation request", () => {
    const urls = ["https://cua.test/expired/", "https://cua.test/fresh/"];
    const previewUrl = vi.fn(() => Effect.succeed(urls.shift()!));
    const requested: string[] = [];
    const responses = [
      new Response("unavailable", { status: 503 }),
      new Response('data: {"success":true,"size":{"width":1920,"height":1080}}\n\n'),
    ];
    const cua = gateway(async (input) => {
      requested.push(urlOf(input));
      return responses.shift()!;
    }, { previewUrl });
    return Effect.gen(function* () {
      const client = yield* cua.client;
      expect(yield* client.command("get_screen_size")).toMatchObject({ success: true, transport_retries: 1 });
      expect(previewUrl).toHaveBeenCalledTimes(2);
      expect(requested[0]).toContain("/expired/cmd");
      expect(requested[1]).toContain("/fresh/cmd");
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("does not replay a mutating CUA command after an ambiguous transient failure", () => {
    const fetch = vi.fn(async () => new Response("unavailable", { status: 503 }));
    const cua = gateway(fetch);
    return Effect.gen(function* () {
      const client = yield* cua.client;
      expect((yield* Effect.flip(client.command("left_click", { x: 1, y: 2 }))).message).toContain("failed with HTTP 503");
      expect(fetch).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("keeps the request timeout active while consuming the response body", () => {
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
      },
    })));
    const cua = gateway(fetch);
    return Effect.gen(function* () {
      const client = yield* cua.client;
      const command = yield* Effect.forkChild(client.command("left_click", { x: 1, y: 2 }));
      yield* flush;
      yield* TestClock.adjust(55_000);
      expect((yield* Effect.flip(Fiber.join(command))).message).toContain("CUA gateway request timed out after 55000ms");
      expect(fetch).toHaveBeenCalledOnce();
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("shares one signed preview URL across concurrent inspection requests", () => {
    const server = gatewayServer([...REQUIRED_COMMANDS, "get_desktop_state"], (command) =>
      command === "version"
        ? Response.json({ success: true, protocol: 1, package: "autopr-cua-gateway", version: "1.0.0" })
        : undefined);
    const cua = gateway(server.fetch);
    return Effect.gen(function* () {
      const client = yield* cua.client;
      expect(yield* client.inspect).toEqual({
        status: "ok",
        os_type: "linux",
        backend: "cua-driver",
        cursor: {
          available: false,
          enabled: false,
          capabilities: [],
          reason: expect.stringContaining("does not expose the required agent cursor commands"),
        },
      });
      expect(cua.previewUrl).toHaveBeenCalledTimes(1);
      assert.isTrue(yield* client.supports("get_desktop_state"));
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("accepts an unlabeled implicit embedded cursor and masks the hardware pointer", () => {
    const server = gatewayServer([...REQUIRED_COMMANDS, "get_desktop_state", ...CURSOR_COMMANDS], (command) =>
      command === "get_agent_cursor_state"
        ? new Response(`data: ${JSON.stringify({
            success: true,
            session: null,
            implicit: true,
            label_visible: false,
            enabled: true,
            theme: { id: "cua.default" },
            runtime_mode: "embedded",
          })}\n\n`)
        : undefined);
    const cua = gateway(server.fetch);
    return Effect.gen(function* () {
      const client = yield* cua.client;
      expect(yield* client.ensureReady).toMatchObject({
        backend: "cua-driver",
        cursor: { available: true, enabled: true, implicit: true, labelVisible: false, theme: "cua.default", runtimeMode: "embedded" },
      });
      expect(yield* client.ensureReady).toMatchObject({ cursor: { available: true, enabled: true } });
      expect(cua.run).toHaveBeenCalledTimes(1);
      expect(cua.run.mock.calls[0]?.[0]).toContain("xsetroot -xcf /usr/share/icons/AutoPRHidden/cursors/left_ptr 32");
      expect(server.sent).not.toContain("set_agent_cursor_enabled");
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("accepts the cursorless embedded session without restarting a healthy gateway", () => {
    const server = gatewayServer([...REQUIRED_COMMANDS, "get_desktop_state", ...CURSOR_COMMANDS], (command) =>
      command === "get_agent_cursor_state"
        ? Response.json({
            success: true,
            session: null,
            implicit: true,
            label_visible: false,
            enabled: false,
            theme: { id: "cua.default" },
            runtime_mode: "embedded",
          })
        : undefined);
    const cua = gateway(server.fetch);
    return Effect.gen(function* () {
      expect(yield* (yield* cua.client).ensureReady).toMatchObject({
        backend: "cua-driver",
        cursor: { available: true, enabled: false, implicit: true, labelVisible: false, runtimeMode: "embedded" },
      });
      expect(cua.run).toHaveBeenCalledOnce();
      expect(cua.run.mock.calls[0]?.[0]).toContain("xsetroot -cursor_name left_ptr");
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("keeps the cursor theme when the gateway reports an unknown reduced-motion value", () => {
    const server = gatewayServer([...REQUIRED_COMMANDS, "get_desktop_state", ...CURSOR_COMMANDS], (command) =>
      command === "get_agent_cursor_state"
        ? Response.json({
            success: true,
            session: null,
            implicit: true,
            label_visible: false,
            enabled: false,
            theme: { id: "cua.default", reduced_motion: null },
            runtime_mode: "embedded",
          })
        : undefined);
    const cua = gateway(server.fetch);
    return Effect.gen(function* () {
      const status = yield* (yield* cua.client).ensureReady;
      expect(status.cursor).toMatchObject({ theme: "cua.default" });
      assert.isUndefined(status.cursor?.reducedMotion);
      // A label-safe cursor needs only pointer setup, not a gateway restart.
      expect(cua.run).toHaveBeenCalledOnce();
      expect(cua.run.mock.calls[0]?.[0]).not.toContain("autopr-cua-gateway");
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("disables a labeled cursor when the gateway cannot prove it is safe", () => {
    let enabled = true;
    let disableCalls = 0;
    const server = gatewayServer(
      [...REQUIRED_COMMANDS, "get_desktop_state", ...CURSOR_COMMANDS, "set_agent_cursor_enabled"],
      (command, params) => {
        if (command === "set_agent_cursor_enabled") {
          enabled = params?.enabled === true;
          disableCalls += 1;
        }
        if (command !== "get_agent_cursor_state") return undefined;
        return new Response(`data: ${JSON.stringify({
          success: true,
          session: `generation-${disableCalls}`,
          implicit: false,
          label_visible: true,
          enabled,
          theme: { id: "dev.autopr.cursor.neon", reduced_motion: "off" },
          runtime_mode: "daemon",
        })}\n\n`);
      },
    );
    const cua = gateway(server.fetch);
    return Effect.gen(function* () {
      expect(yield* (yield* cua.client).ensureReady).toMatchObject({
        cursor: {
          enabled: false,
          implicit: false,
          labelVisible: true,
          reason: expect.stringContaining("labeled legacy cursor was disabled"),
        },
      });
      expect(disableCalls).toBe(1);
      expect(cua.run).toHaveBeenCalledTimes(2);
      expect(cua.run.mock.calls[1]?.[0]).toContain("xsetroot -cursor_name left_ptr");
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("does not enable the native pointer when disabling a labeled cursor fails", () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error("recovery unavailable"))
      .mockResolvedValue({ exitCode: 0, timedOut: false, stdout: "", stderr: "", output: "" });
    const server = gatewayServer(
      [...REQUIRED_COMMANDS, "get_desktop_state", ...CURSOR_COMMANDS, "set_agent_cursor_enabled"],
      (command) => {
        if (command === "get_agent_cursor_state") {
          return new Response(`data: ${JSON.stringify({
            success: true,
            session: "legacy-session",
            implicit: false,
            label_visible: true,
            enabled: true,
            theme: { id: "legacy.labeled" },
            runtime_mode: "daemon",
          })}\n\n`);
        }
        return command === "set_agent_cursor_enabled"
          ? new Response('data: {"success":false,"error":"overlay did not stop"}\n\n')
          : undefined;
      },
    );
    const cua = gateway(server.fetch, { run });
    return Effect.gen(function* () {
      const error = yield* Effect.flip((yield* cua.client).ensureReady);
      assert.strictEqual(error.message, "Could not disable the labeled legacy cursor: CUA gateway command failed: overlay did not stop");
      expect(run).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("restores the native pointer when the implicit overlay is unavailable", () => {
    const server = gatewayServer([...REQUIRED_COMMANDS, "get_desktop_state", ...CURSOR_COMMANDS], (command) =>
      command === "get_agent_cursor_state"
        ? new Response(`data: ${JSON.stringify({
            success: true,
            session: null,
            implicit: true,
            label_visible: false,
            enabled: false,
            theme: { id: "cua.default" },
            runtime_mode: "daemon",
          })}\n\n`)
        : undefined);
    const cua = gateway(server.fetch);
    return Effect.gen(function* () {
      expect(yield* (yield* cua.client).ensureReady).toMatchObject({
        backend: "cua-driver",
        cursor: { enabled: false, implicit: true, labelVisible: false, runtimeMode: "daemon" },
      });
      expect(cua.run).toHaveBeenCalledTimes(2);
      expect(cua.run.mock.calls[1]?.[0]).toContain("xsetroot -cursor_name left_ptr");
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("keeps native fallback available while reporting that the agent cursor is unavailable", () => {
    const server = gatewayServer(REQUIRED_COMMANDS, () => undefined);
    const cua = gateway(server.fetch);
    return Effect.gen(function* () {
      expect(yield* (yield* cua.client).ensureReady).toMatchObject({
        backend: "native",
        cursor: {
          available: false,
          enabled: false,
          recoveryAttempted: true,
          reason: expect.stringContaining("native computer use and sandbox recording remain active"),
        },
      });
      expect(cua.run).toHaveBeenCalledTimes(2);
      expect(server.sent).not.toContain("set_agent_cursor_enabled");
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("joins an in-flight gateway restart before concurrent callers can continue", () => {
    let finishRecovery: (() => void) | undefined;
    const run = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => {
        finishRecovery = () => resolve({ exitCode: 0, timedOut: false, stdout: "", stderr: "", output: "" });
      }))
      .mockResolvedValue({ exitCode: 0, timedOut: false, stdout: "", stderr: "", output: "" });
    const server = gatewayServer(REQUIRED_COMMANDS, () => undefined);
    const cua = gateway(server.fetch, { run });
    return Effect.gen(function* () {
      const client = yield* cua.client;
      const first = yield* Effect.forkChild(client.ensureReady);
      const second = yield* Effect.forkChild(client.ensureReady);
      yield* flush;
      expect(run).toHaveBeenCalledTimes(1);
      assert.isUndefined(second.pollUnsafe());

      finishRecovery?.();
      assert.strictEqual((yield* Fiber.join(first)).backend, "native");
      assert.strictEqual((yield* Fiber.join(second)).backend, "native");
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("allows an immediate restart retry after startup fails", () => {
    const run = vi.fn(async () => {
      throw new Error("transient startup failure");
    });
    const cua = gateway(async () => {
      throw new Error("gateway unavailable");
    }, { run });
    return Effect.gen(function* () {
      const client = yield* cua.client;
      expect((yield* Effect.flip(client.ensureReady)).message).toContain("transient startup failure");
      expect((yield* Effect.flip(client.ensureReady)).message).toContain("transient startup failure");
      expect(run).toHaveBeenCalledTimes(2);
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("starts no gateway inspection after the readiness deadline", () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("connection refused");
    });
    const cua = gateway(fetch);
    return Effect.gen(function* () {
      const client = yield* cua.client;
      const ready = yield* Effect.forkChild(client.ensureReady);
      yield* advance(45_000, 500);
      const inspections = fetch.mock.calls.length;
      expect(inspections).toBeGreaterThan(0);

      yield* advance(5_000, 500);
      expect((yield* Effect.flip(Fiber.join(ready))).message).toContain("CUA gateway did not become ready: connection refused");
      expect(fetch).toHaveBeenCalledTimes(inspections);
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("restarts the gateway at most once a minute per sandbox", () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("connection refused");
    });
    const cua = gateway(fetch);
    return Effect.gen(function* () {
      const client = yield* cua.client;
      const first = yield* Effect.forkChild(client.ensureReady);
      yield* advance(46_000, 500);
      yield* Effect.flip(Fiber.join(first));
      const second = yield* Effect.forkChild(client.ensureReady);
      yield* advance(46_000, 500);
      yield* Effect.flip(Fiber.join(second));
      expect(cua.run).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(cua.layer));
  });

  it.effect("restarts the gateway when pointer setup fails for a safe cursor", () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error("xsetroot failed"))
      .mockResolvedValue({ exitCode: 0, timedOut: false, stdout: "", stderr: "", output: "" });
    const server = gatewayServer([...REQUIRED_COMMANDS, "get_desktop_state", ...CURSOR_COMMANDS], (command) =>
      command === "get_agent_cursor_state"
        ? Response.json({
            success: true,
            session: null,
            implicit: true,
            label_visible: false,
            enabled: false,
            theme: { id: "cua.default" },
            runtime_mode: "embedded",
          })
        : undefined);
    const cua = gateway(server.fetch, { run });
    return Effect.gen(function* () {
      expect(yield* (yield* cua.client).ensureReady).toMatchObject({ cursor: { recoveryAttempted: true } });
      // Pointer setup, gateway restart, then pointer setup again.
      expect(run).toHaveBeenCalledTimes(3);
      expect(run.mock.calls[1]?.[0]).toContain("autopr-cua-gateway");
    }).pipe(Effect.provide(cua.layer));
  });
});
