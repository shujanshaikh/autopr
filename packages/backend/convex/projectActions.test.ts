import { SandboxError, SandboxNotFound, type Sandboxes } from "@autopr/agent/sandbox";
import { dockSandboxId } from "@autopr/shared/dock";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { fakeSandboxes } from "./lib/effect.test-helper";
import { deleteProjectSandbox } from "./projectActions";

const onDevice = dockSandboxId("device-1", "thread-1");

const deleting = (sandboxId: string, status: ReturnType<Sandboxes["Service"]["status"]>) => {
  const deleted: string[] = [];
  const { layer } = fakeSandboxes({ overrides: {
    status: () => status,
    delete: (id) => Effect.sync(() => void deleted.push(id)),
  } });
  return Effect.as(Effect.provide(deleteProjectSandbox(sandboxId), layer), deleted);
};

describe("deleting a project's sandboxes", () => {
  it.effect("removes the worktree from a device that is connected", () => Effect.gen(function* () {
    expect(yield* deleting(onDevice, Effect.succeed({ status: "started" }))).toEqual([onDevice]);
  }));

  it.effect("does not wait for a device that is offline or no longer paired", () => Effect.gen(function* () {
    expect(yield* deleting(onDevice, Effect.succeed({ status: "stopped" }))).toEqual([]);
    const unpaired = new SandboxError({ sandboxId: onDevice, reason: new SandboxNotFound({ message: "No longer paired." }) });
    expect(yield* deleting(onDevice, Effect.fail(unpaired))).toEqual([]);
  }));

  it.effect("deletes a cloud sandbox without asking for its state", () => Effect.gen(function* () {
    expect(yield* deleting("machine-1", Effect.die("not asked"))).toEqual(["machine-1"]);
  }));
});
