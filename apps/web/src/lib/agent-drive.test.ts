import { it } from "@effect/vitest";
import { DriveSyncError, type MountedDrive } from "@autopr/agent";
import { getFunctionName } from "convex/server";
import { Effect, Layer } from "effect";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect } from "vite-plus/test";

import { AgentConvex } from "#/trigger/convex";
import { makeAgentTurnDrive } from "./agent-drive";

const objects = new Map<string, Buffer>();
let server: Server;
let base = "";

beforeAll(async () => {
  server = createServer((request, response) => {
    const key = request.url!.slice(1);
    if (request.method === "PUT") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        objects.set(key, Buffer.concat(chunks));
        response.end();
      });
      return;
    }
    const body = objects.get(key);
    response.statusCode = body ? 200 : 404;
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

function convexLayer(
  commitStatus: "saved" | "full" = "saved",
  prepareStatus: "ready" | "full" = "ready",
  { skipPath, unstagedKeys = [], conflicts = [] }: { skipPath?: string; unstagedKeys?: string[]; conflicts?: string[] } = {},
) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const layer = Layer.succeed(AgentConvex, AgentConvex.of({
    action: (ref, args) => Effect.suspend(() => {
      const name = getFunctionName(ref);
      calls.push({ name, args });
      if (name === "drive:agentMount") {
        return Effect.succeed({
          usedBytes: 5,
          quotaBytes: 100,
          files: [{ scope: "personal", path: "AGENTS.md", key: "k1", url: `${base}/k1` }],
        }) as never;
      }
      if (name === "drive:agentPrepareUploads") {
        const files = (args as { files: Array<{ scope: string; path: string }> }).files.filter((file) => file.path !== skipPath);
        return Effect.succeed(prepareStatus === "full"
          ? { status: "full", usedBytes: 99 }
          : { status: "ready", uploads: files.map((file, index) => ({ ...file, key: `new-${index}`, url: `${base}/new-${index}` })) }) as never;
      }
      if (name === "drive:agentCommit") return Effect.succeed({
          status: commitStatus,
          usedBytes: 9,
          conflicts,
          unstagedKeys,
          deletesApplied: commitStatus === "saved" && unstagedKeys.length === 0 && (args as { deletes: unknown[] }).deletes.length > 0,
        }) as never;
      return Effect.succeed(null) as never;
    }),
  }));
  return { layer, calls };
}

function mountedDrive(saved: unknown[]): MountedDrive {
  return {
    mount: { root: ".autopr/drive/thread-1", files: [], usedBytes: 0, quotaBytes: 100 },
    changes: Effect.succeed({
      upserts: [{ scope: "project", path: "notes/today.md", baseKey: "k0", sha256: "abc", size: 5, read: Effect.succeed(new TextEncoder().encode("hello")) }],
      deletes: [{ scope: "personal", path: "old.md", baseKey: "k9" }],
    }),
    saved: (files, deletes) => Effect.sync(() => {
      saved.push({ files, deletes });
    }),
  };
}

const grant = { threadId: "thread-1", persistenceToken: "token-1", assistantMessageId: "message-1" };

describe("makeAgentTurnDrive", () => {
  it.effect("downloads mounted files through their signed URLs", () => {
    const convex = convexLayer();
    objects.set("k1", Buffer.from("Use pnpm."));
    return Effect.gen(function* () {
      const drive = yield* makeAgentTurnDrive(grant);
      const mount = yield* drive.load;
      expect(convex.calls[0]).toEqual({ name: "drive:agentMount", args: grant });
      expect(mount.usedBytes).toBe(5);
      expect(mount.root).toBe(".autopr/drive/thread-1");
      expect(new TextDecoder().decode(yield* mount.files[0]!.load)).toBe("Use pnpm.");
    }).pipe(Effect.provide(convex.layer));
  });

  it.effect("mounts the Pilot's Drive when Convex says the thread is a Pilot or in a crew", () => {
    const layer = Layer.succeed(AgentConvex, AgentConvex.of({
      action: () => Effect.succeed({
        usedBytes: 0,
        quotaBytes: 100,
        pilotRole: "crew",
        files: [{ scope: "pilot", path: "CREW.md", key: "k9", url: `${base}/k9` }],
      }) as never,
    }));
    return Effect.gen(function* () {
      const mount = yield* (yield* makeAgentTurnDrive(grant)).load;
      expect(mount.pilotRole).toBe("crew");
      expect(mount.files.map(({ scope, path }) => `${scope}:${path}`)).toEqual(["pilot:CREW.md"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("uploads changed files, commits them with deletions, and records the new keys", () => {
    const convex = convexLayer();
    const saved: unknown[] = [];
    return Effect.gen(function* () {
      const drive = yield* makeAgentTurnDrive(grant);
      yield* drive.save(mountedDrive(saved));
      expect(objects.get("new-0")?.toString()).toBe("hello");
      expect(convex.calls.map((call) => call.name)).toEqual(["drive:agentPrepareUploads", "drive:agentCommit"]);
      expect(convex.calls[0]?.args).toMatchObject({
        files: [{ scope: "project", path: "notes/today.md", sizeBytes: 5, baseKey: "k0" }],
        deletes: [{ scope: "personal", path: "old.md" }],
      });
      expect(convex.calls[1]?.args).toMatchObject({
        upserts: [{ scope: "project", path: "notes/today.md", key: "new-0", baseKey: "k0" }],
        deletes: [{ scope: "personal", path: "old.md", baseKey: "k9" }],
      });
      expect(saved).toEqual([{
        files: [{ scope: "project", path: "notes/today.md", key: "new-0", sha256: "abc", baseKey: "k0" }],
        deletes: [{ scope: "personal", path: "old.md", baseKey: "k9" }],
      }]);
    }).pipe(Effect.provide(convex.layer));
  });

  it.effect("defers deletions when an upload fails, so a rename never loses the source", () => {
    const convex = convexLayer();
    const saved: unknown[] = [];
    const drive = mountedDrive(saved);
    const failing: MountedDrive = {
      ...drive,
      changes: Effect.map(drive.changes, (changes) => ({
        ...changes,
        upserts: [...changes.upserts, {
          scope: "project" as const,
          path: "renamed.md",
          sha256: "def",
          size: 3,
          read: Effect.fail(new DriveSyncError({ message: "sandbox gone" })),
        }],
      })),
    };
    return Effect.gen(function* () {
      yield* Effect.flatMap(makeAgentTurnDrive(grant), (turnDrive) => turnDrive.save(failing));
      expect(convex.calls[1]?.args).toMatchObject({ upserts: [{ path: "notes/today.md" }], deletes: [] });
      expect(saved).toEqual([{ files: [expect.objectContaining({ path: "notes/today.md" })], deletes: [] }]);
    }).pipe(Effect.provide(convex.layer));
  });

  it.effect("defers deletions when the server skips a destination path", () => {
    const convex = convexLayer("saved", "ready", { skipPath: "notes/today.md" });
    const saved: unknown[] = [];
    return Effect.gen(function* () {
      yield* Effect.flatMap(makeAgentTurnDrive(grant), (turnDrive) => turnDrive.save(mountedDrive(saved)));
      expect(convex.calls[1]?.args).toMatchObject({ upserts: [], deletes: [] });
      expect(saved).toEqual([{ files: [], deletes: [] }]);
    }).pipe(Effect.provide(convex.layer));
  });

  it.effect("records only the changes Convex applied", () => {
    const convex = convexLayer("saved", "ready", { unstagedKeys: ["new-0"] });
    const saved: unknown[] = [];
    return Effect.gen(function* () {
      yield* Effect.flatMap(makeAgentTurnDrive(grant), (turnDrive) => turnDrive.save(mountedDrive(saved)));
      expect(saved).toEqual([{ files: [], deletes: [] }]);
    }).pipe(Effect.provide(convex.layer));
  });

  it.effect("does not record changes Convex skipped as conflicts", () => {
    const convex = convexLayer("saved", "ready", { conflicts: ["notes/today.md", "old.md"] });
    const saved: unknown[] = [];
    return Effect.gen(function* () {
      yield* Effect.flatMap(makeAgentTurnDrive(grant), (turnDrive) => turnDrive.save(mountedDrive(saved)));
      expect(saved).toEqual([{ files: [], deletes: [] }]);
    }).pipe(Effect.provide(convex.layer));
  });

  it.effect("keeps the old Drive state when Drive is full", () => {
    const full = convexLayer("saved", "full");
    const rejected = convexLayer("full");
    const saved: unknown[] = [];
    return Effect.gen(function* () {
      const save = Effect.flatMap(makeAgentTurnDrive(grant), (drive) => drive.save(mountedDrive(saved)));
      expect(yield* save.pipe(Effect.provide(full.layer))).toBe(false);
      expect(full.calls.map((call) => call.name)).toEqual(["drive:agentPrepareUploads"]);
      expect(yield* save.pipe(Effect.provide(rejected.layer))).toBe(false);
      expect(yield* save.pipe(Effect.provide(convexLayer().layer))).toBe(true);
      saved.length = 0;
      expect(rejected.calls.map((call) => call.name)).toEqual(["drive:agentPrepareUploads", "drive:agentCommit"]);
      expect(saved).toEqual([]);
    });
  });

  it.effect("records only repository skills for the composer", () => {
    const convex = convexLayer();
    return Effect.gen(function* () {
      const drive = yield* makeAgentTurnDrive(grant);
      yield* drive.recordSkills([
        { name: "deploy", description: "Use when deploying.", path: ".agents/skills/deploy/SKILL.md", source: "repository" },
        { name: "notes", path: ".autopr/drive/personal/skills/notes/SKILL.md", source: "drive" },
      ]);
      expect(convex.calls).toEqual([{
        name: "drive:agentRecordSkills",
        args: { ...grant, skills: [{ name: "deploy", description: "Use when deploying.", path: ".agents/skills/deploy/SKILL.md" }] },
      }]);
    }).pipe(Effect.provide(convex.layer));
  });
});
