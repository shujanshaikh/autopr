import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vite-plus/test";

import { actionContext, fakeActionCtx, fakeHandle, fakeSandboxes } from "./effect.test-helper";
import { SandboxPreviews, terminalCommand, terminalWebsocketUrl } from "./sandboxPreviews";

function setup(run: (command: string) => Promise<{ exitCode: number; stdout: string; stderr: string; output: string }>) {
  const keepAlive = vi.fn(() => Effect.void);
  const sdk = { run: vi.fn(run) };
  const handle = { ...fakeHandle(), keepAlive: Effect.suspend(keepAlive), attach: Effect.succeed(sdk as never) };
  const hostPort = vi.fn((_sandboxId: string, port: number) =>
    Effect.succeed(`https://box-node-1-${port}.on.boat.dev/?_token=secret`));
  const streamUrl = vi.fn((_sandboxId: string, surface: string) =>
    Effect.succeed(`https://box-node-1-${surface}.on.boat.dev/stream.html?hostId=1#token=secret`));
  const sandboxes = fakeSandboxes({ handle, overrides: { hostPort, streamUrl } });
  sandboxes.start.mockImplementation(() => Effect.succeed(handle));
  const layer = SandboxPreviews.layer.pipe(
    Layer.provide(sandboxes.layer),
    Layer.provideMerge(actionContext(fakeActionCtx())),
  );
  return { layer, sdk, hostPort, streamUrl, keepAlive, start: sandboxes.start };
}

const ok = async () => ({ exitCode: 0, stdout: "", stderr: "", output: "" });

describe("desktop previews", () => {
  it.effect("wakes the sandbox and returns Boat's desktop stream", () => {
    const { layer, start, streamUrl } = setup(ok);
    return Effect.gen(function* () {
      const preview = yield* SandboxPreviews.use((previews) => previews.stream({ sandboxId: "sandbox-1" }, "desktop"));
      expect(preview).toEqual({ url: "https://box-node-1-desktop.on.boat.dev/stream.html?hostId=1#token=secret" });
      expect(start).toHaveBeenCalledWith("sandbox-1");
      expect(streamUrl).toHaveBeenCalledWith("sandbox-1", "desktop");
    }).pipe(Effect.provide(layer));
  });

  it.effect("returns Boat's browser-only stream for the browser surface", () => {
    const { layer, streamUrl } = setup(ok);
    return Effect.gen(function* () {
      const preview = yield* SandboxPreviews.use((previews) => previews.stream({ sandboxId: "sandbox-1" }, "browser"));
      expect(preview).toEqual({ url: "https://box-node-1-browser.on.boat.dev/stream.html?hostId=1#token=secret" });
      expect(streamUrl).toHaveBeenCalledWith("sandbox-1", "browser");
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps an open viewer's sandbox awake", () => {
    const { layer, start } = setup(ok);
    return Effect.gen(function* () {
      yield* SandboxPreviews.use((previews) => previews.refreshActivity({ sandboxId: "sandbox-1" }));
      expect(start).toHaveBeenCalledExactlyOnceWith("sandbox-1");
    }).pipe(Effect.provide(layer));
  });
});

describe("terminal previews", () => {
  it("starts one loopback ttyd with a clean environment and a fresh hosted-port token", () => {
    expect(terminalCommand).toContain("--port 7681 --interface lo --writable --url-arg");
    expect(terminalCommand).toContain(`cd -- "$1" 2>/dev/null || cd ~;`);
    expect(terminalCommand).toContain(". /home/user/.autopr/env");
    expect(terminalCommand).toContain("sha256sum -c -");
    expect(terminalCommand).toContain("setsid env -i HOME=/home/user ");
    expect(terminalCommand).toContain("--exit-no-conn");
    expect(terminalCommand).toContain("ss -Htn state established '( sport = :7681 )'");
    expect(terminalCommand.indexOf("if ! host hide 7681")).toBeLessThan(terminalCommand.indexOf("setsid env -i"));
    expect(terminalCommand).not.toContain("$HOME");
    expect(terminalCommand.indexOf("unset")).toBeLessThan(terminalCommand.indexOf("set -eu"));
    expect(terminalCommand.indexOf("flock 9")).toBeLessThan(terminalCommand.indexOf("host hide 7681"));
    expect(terminalCommand).toContain("2>&1 9>&- &");
  });

  it("connects to ttyd's socket through the hosted port and keeps the token", () => {
    expect(terminalWebsocketUrl("https://box-1-7681.on.boat.dev/?_token=secret", "/home/user/my repo"))
      .toBe("wss://box-1-7681.on.boat.dev/ws?_token=secret&arg=%2Fhome%2Fuser%2Fmy+repo");
  });

  it.effect("hosts the terminal port once ttyd is listening", () => {
    const { layer, sdk, hostPort } = setup(ok);
    return Effect.gen(function* () {
      const preview = yield* SandboxPreviews.use((previews) => previews.terminal({ sandboxId: "sandbox-1" }, "/home/user/repo"));
      expect(preview).toEqual({ websocketUrl: "wss://box-node-1-7681.on.boat.dev/ws?_token=secret&arg=%2Fhome%2Fuser%2Frepo" });
      expect(sdk.run).toHaveBeenCalledTimes(1);
      expect(hostPort).toHaveBeenCalledWith("sandbox-1", 7681);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports why ttyd did not start and hosts nothing", () => {
    const { layer, hostPort } = setup(async () => ({ exitCode: 1, stdout: "", stderr: "checksum mismatch", output: "" }));
    return Effect.gen(function* () {
      const error = yield* Effect.flip(SandboxPreviews.use((previews) => previews.terminal({ sandboxId: "sandbox-1" }, "/home/user/repo")));
      expect(error).toMatchObject({ _tag: "PreviewError", message: "checksum mismatch" });
      expect(hostPort).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });
});
