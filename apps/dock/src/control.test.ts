import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { describe, expect } from "vite-plus/test";

import { holdDock, runningDock } from "./control";
import { dockLayer, tempFolder } from "./device.test-helper";
import { WINDOWS } from "./paths";

const status = () => ({ pid: process.pid, version: "1", online: true });

describe("one dock per user", () => {
  it.live("refuses a second dock while one runs", () => Effect.gen(function* () {
    const root = yield* tempFolder;
    yield* Effect.gen(function* () {
      yield* holdDock(status);
      expect((yield* Effect.flip(holdDock(status))).message).toContain(`as process ${process.pid}`);
      expect(Option.getOrThrow(yield* runningDock)).toEqual(status());
    }).pipe(Effect.provide(dockLayer(root)));
  }));

  it.live.skipIf(WINDOWS)("starts again after the last dock crashed", () => Effect.gen(function* () {
    const root = yield* tempFolder;
    const crash = `require("node:net").createServer().listen(${JSON.stringify(join(root, "dock.sock"))}, () => process.kill(process.pid, "SIGKILL"))`;
    expect(spawnSync(process.execPath, ["-e", crash]).signal).toBe("SIGKILL");
    yield* Effect.gen(function* () {
      expect(Option.isNone(yield* runningDock)).toBe(true);
      yield* holdDock(status);
      expect(Option.isSome(yield* runningDock)).toBe(true);
    }).pipe(Effect.provide(dockLayer(root)));
  }));
});
