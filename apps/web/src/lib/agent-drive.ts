import { DriveSyncError, type DriveMount, type MountedDrive } from "@autopr/agent";
import { api } from "@autopr/backend/convex/_generated/api";
import { driveSandboxRoot } from "@autopr/shared/drive";
import type { Skill } from "@autopr/shared/skills";
import { Effect, Option } from "effect";

import { AgentConvex } from "#/trigger/convex";

export interface AgentDriveGrant {
  threadId: string;
  persistenceToken: string;
  assistantMessageId: string;
}

export interface AgentTurnDrive {
  readonly load: Effect.Effect<DriveMount, unknown>;
  readonly save: (drive: MountedDrive, options?: { readonly keepDeleted: boolean }) => Effect.Effect<boolean>;
  readonly recordSkills: (skills: ReadonlyArray<Skill>) => Effect.Effect<void>;
}

const transfer = (message: string, evaluate: () => Promise<Response>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => new DriveSyncError({ message, cause }) }).pipe(
    Effect.flatMap((response) => response.ok
      ? Effect.succeed(response)
      : Effect.fail(new DriveSyncError({ message: `${message} (${response.status})` }))),
  );

export const makeAgentTurnDrive = Effect.fn("makeAgentTurnDrive")(function* (grant: AgentDriveGrant) {
  const convex = yield* AgentConvex;
  const args = {
    threadId: grant.threadId,
    persistenceToken: grant.persistenceToken,
    assistantMessageId: grant.assistantMessageId,
  };

  const drive: AgentTurnDrive = {
    load: Effect.map(convex.action(api.drive.agentMount, args), (mount): DriveMount => ({
      root: driveSandboxRoot(grant.threadId),
      usedBytes: mount.usedBytes,
      quotaBytes: mount.quotaBytes,
      ...(mount.pilotRole ? { pilotRole: mount.pilotRole } : {}),
      files: mount.files.map((file) => ({
        scope: file.scope,
        path: file.path,
        key: file.key,
        load: transfer(`Could not download ${file.path} from Drive`, () => fetch(file.url)).pipe(
          Effect.flatMap((response) => Effect.tryPromise({
            try: () => response.arrayBuffer(),
            catch: (cause) => new DriveSyncError({ message: `Could not download ${file.path} from Drive`, cause }),
          })),
          Effect.map((buffer) => new Uint8Array(buffer)),
        ),
      })),
    })),
    save: (mounted, { keepDeleted } = { keepDeleted: false }) => Effect.gen(function* () {
      const changes = yield* mounted.changes;
      const { upserts } = changes;
      const deletes = keepDeleted ? [] : changes.deletes;
      if (upserts.length === 0 && deletes.length === 0) return true;
      const prepared = yield* convex.action(api.drive.agentPrepareUploads, {
        ...args,
        files: upserts.map(({ scope, path, size, baseKey }) => ({ scope, path, sizeBytes: size, ...(baseKey ? { baseKey } : {}) })),
        deletes: deletes.map(({ scope, path, baseKey }) => ({ scope, path, baseKey })),
      });
      if (prepared.status === "full") {
        return yield* Effect.as(Effect.logWarning("Drive is full; this turn's Drive changes were not saved"), false);
      }
      const attempts = yield* Effect.forEach(prepared.uploads, (upload) => Effect.gen(function* () {
        const file = upserts.find((candidate) => candidate.scope === upload.scope && candidate.path === upload.path)!;
        const bytes = yield* file.read;
        yield* transfer(`Could not upload ${file.path} to Drive`, () => fetch(upload.url, {
          method: "PUT",
          body: new Blob([bytes as Uint8Array<ArrayBuffer>]),
        }));
        return { scope: upload.scope, path: upload.path, key: upload.key, sha256: file.sha256, baseKey: file.baseKey };
      }).pipe(
        Effect.tapError((error) => Effect.logWarning("Skipping a Drive file that could not be uploaded", error)),
        Effect.option,
      ), { concurrency: 4 });
      const uploaded = attempts.flatMap((attempt) => Option.isSome(attempt) ? [attempt.value] : []);
      const committedDeletes = uploaded.length === upserts.length ? deletes : [];
      const result = yield* convex.action(api.drive.agentCommit, {
        ...args,
        upserts: uploaded.map(({ scope, path, key, baseKey }) => ({ scope, path, key, ...(baseKey ? { baseKey } : {}) })),
        deletes: committedDeletes.map(({ scope, path, baseKey }) => ({ scope, path, baseKey })),
      });
      if (result.status === "full") {
        return yield* Effect.as(Effect.logWarning("Drive is full; this turn's Drive changes were not saved"), false);
      }
      if (result.conflicts.length > 0) {
        yield* Effect.logWarning("Kept newer Drive versions saved elsewhere during this turn").pipe(
          Effect.annotateLogs({ paths: result.conflicts.join(", ") }),
        );
      }
      const skipped = new Set(result.conflicts);
      const unstaged = new Set(result.unstagedKeys);
      yield* mounted.saved(
        uploaded.filter((file) => !unstaged.has(file.key) && !skipped.has(file.path)),
        result.deletesApplied ? committedDeletes.filter((file) => !skipped.has(file.path)) : [],
      );
      return uploaded.length === upserts.length && result.unstagedKeys.length === 0 && result.conflicts.length === 0;
    }).pipe(
      Effect.timeout("2 minutes"),
      Effect.catchCause((cause) => Effect.as(Effect.logError("Could not save Drive changes", cause), false)),
    ),
    recordSkills: (skills) => convex.action(api.drive.agentRecordSkills, {
      ...args,
      skills: skills.flatMap((skill) => skill.source === "repository"
        ? [{ name: skill.name, path: skill.path, ...(skill.description ? { description: skill.description } : {}) }]
        : []),
    }).pipe(Effect.catch((error) => Effect.logWarning("Could not record repository skills", error)), Effect.asVoid),
  };
  return drive;
});
