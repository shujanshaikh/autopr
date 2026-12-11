import { it } from "@effect/vitest";
import { Effect, Option, Path } from "effect";
import { describe, expect } from "vite-plus/test";

import { Commands } from "./commands";
import { DockControl } from "./control";
import { dockLayer, tempFolder, WINDOWS } from "./device.test-helper";

const STATUS = { pid: process.pid, version: "1", online: true };
const status = Effect.succeed(STATUS);

describe("one dock per user", () => {
  it.live("refuses a second dock while one runs", () => Effect.gen(function* () {
    const root = yield* tempFolder;
    yield* Effect.gen(function* () {
      const control = yield* DockControl;
      yield* control.hold(status);
      expect((yield* Effect.flip(control.hold(status))).message).toContain(`as process ${process.pid}`);
      expect(yield* control.running).toEqual(Option.some(STATUS));
    }).pipe(Effect.provide(dockLayer(root)));
  }));

  it.live.skipIf(WINDOWS)("starts again after the last dock crashed", () => Effect.gen(function* () {
    const root = yield* tempFolder;
    yield* Effect.gen(function* () {
      const commands = yield* Commands;
      const control = yield* DockControl;
      const path = yield* Path.Path;
      const crash = `require("node:net").createServer().listen(${JSON.stringify(path.join(root, "dock.sock"))}, () => process.kill(process.pid, "SIGKILL"))`;
      expect((yield* Effect.flip(commands.run(process.execPath, ["-e", crash]))).message).toContain("SIGKILL");
      expect(Option.isNone(yield* control.running)).toBe(true);
      yield* control.hold(status);
      expect(Option.isSome(yield* control.running)).toBe(true);
    }).pipe(Effect.provide(dockLayer(root)));
  }));
});
