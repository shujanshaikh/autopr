import { pilotDriveId, type DriveScope } from "@autopr/shared/drive";
import { SKILL_FILE } from "@autopr/shared/skills";
import { Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { ClientError } from "./errors";
import { dbRead, dbWrite } from "./functions";
import { deleteR2Objects } from "./r2";

export const DRIVE_QUOTA_BYTES = 50 * 1024 * 1024;
export const DRIVE_UPLOAD_LIMIT_BYTES = 32 * 1024 * 1024;
export const DRIVE_HISTORY_MS = 24 * 60 * 60 * 1000;
export const DRIVE_TEXT_LIMIT_BYTES = 1024 * 1024;
export const DRIVE_FULL = "DRIVE_FULL";
export const PERSONAL_DRIVE = "personal";

const MAX_PATH_CHARS = 512;
const MAX_SEGMENT_CHARS = 255;


export function projectDrive(projectId: string) {
  return `project:${projectId}`;
}

export function driveProjectId(drive: string) {
  return drive.startsWith("project:") ? drive.slice("project:".length) || undefined : undefined;
}

export const pilotDrive = pilotDriveId;

export function drivePilotThreadId(drive: string) {
  return drive.startsWith("pilot:") ? drive.slice("pilot:".length) || undefined : undefined;
}

export function isDriveId(drive: string) {
  return drive === PERSONAL_DRIVE || driveProjectId(drive) !== undefined || drivePilotThreadId(drive) !== undefined;
}

export function scopeDrive(scope: DriveScope, target: { projectId: string; pilotThreadId?: string }) {
  if (scope === "personal") return PERSONAL_DRIVE;
  if (scope === "project") return projectDrive(target.projectId);
  return target.pilotThreadId ? pilotDrive(target.pilotThreadId) : undefined;
}

function hasControlCharacter(value: string) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function normalizeDrivePath(input: string): string | undefined {
  const segments = input.replace(/\\/g, "/").split("/").filter((segment) => segment !== "" && segment !== ".");
  const path = segments.join("/");
  if (
    segments.length === 0 ||
    path.length > MAX_PATH_CHARS ||
    segments.some((segment) => segment === ".." || segment.length > MAX_SEGMENT_CHARS) ||
    hasControlCharacter(path)
  ) {
    return undefined;
  }
  return path;
}

export const requireDrivePath = Effect.fnUntraced(function* (input: string) {
  const path = normalizeDrivePath(input);
  if (!path) return yield* new ClientError({ code: "INVALID_DRIVE_PATH", message: `"${input}" is not a valid Drive path.` });
  return path;
});

export function driveSkillName(path: string) {
  const match = /^skills\/([^/]+)\/([^/]+)$/.exec(path);
  return match && match[2] === SKILL_FILE ? match[1] : undefined;
}

export function driveObjectKey(authorId: string, id: string) {
  return `drive/${authorId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 160)}/${id}`;
}

export function isDriveObjectKeyFor(authorId: string, key: string) {
  return key.startsWith(driveObjectKey(authorId, ""));
}

export const driveUsage = Effect.fnUntraced(function* (authorId: string) {
  const files = yield* dbRead((db) => db.query("driveFiles").withIndex("by_author_drive_path", (q) => q.eq("authorId", authorId)).collect());
  return files.reduce((total, file) => total + file.sizeBytes, 0);
});

export const driveFile = (authorId: string, drive: string, path: string) =>
  dbRead((db) => db
    .query("driveFiles")
    .withIndex("by_author_drive_path", (q) => q.eq("authorId", authorId).eq("drive", drive).eq("path", path))
    .unique());

export interface DriveUpsert {
  drive: string;
  path: string;
  r2Key: string;
  sizeBytes: number;
  contentType?: string;
  skillName?: string;
  skillDescription?: string;
  baseKey?: string | null;
}

export interface DriveDelete {
  drive: string;
  path: string;
  baseKey?: string;
}

const matchesBase = (baseKey: string | null | undefined, existing: Doc<"driveFiles"> | null) =>
  baseKey === undefined || baseKey === (existing?.r2Key ?? null);

const withExisting = <File extends { drive: string; path: string }>(authorId: string, files: ReadonlyArray<File>) =>
  Effect.forEach(files, (file) => Effect.map(driveFile(authorId, file.drive, file.path), (existing) => ({ file, existing })), {
    concurrency: "unbounded",
  });

export const planDriveChanges = <File extends { drive: string; path: string; sizeBytes: number; baseKey?: string | null }>(
  authorId: string,
  upserts: ReadonlyArray<File>,
  deletes: ReadonlyArray<DriveDelete>,
) => Effect.gen(function* () {
  const candidates = yield* withExisting(authorId, upserts);
  const removals = yield* withExisting(authorId, deletes);
  const planned = candidates.filter(({ file, existing }) => matchesBase(file.baseKey, existing));
  const upsertConflicts = candidates.filter(({ file, existing }) => !matchesBase(file.baseKey, existing));
  const removable = upsertConflicts.length === 0 ? removals : [];
  const removed = removable.flatMap(({ file, existing }) => existing && matchesBase(file.baseKey, existing) ? [existing] : []);
  const conflicts = [
    ...upsertConflicts,
    ...removals.filter(({ existing }) => existing && !removed.includes(existing)),
  ].map(({ file }) => file.path);
  const delta = planned.reduce((total, { file, existing }) => total + file.sizeBytes - (existing?.sizeBytes ?? 0), 0)
    - removed.reduce((total, file) => total + file.sizeBytes, 0);
  const usedBytes = yield* driveUsage(authorId);
  return {
    upserts: planned,
    deletes: removed,
    conflicts,
    delta,
    usedBytes,
    fits: delta <= 0 || usedBytes + delta <= DRIVE_QUOTA_BYTES,
  };
});

const requireNoPathCollisions = Effect.fnUntraced(function* (
  authorId: string,
  upserts: ReadonlyArray<{ drive: string; path: string }>,
  deleting: ReadonlyArray<Doc<"driveFiles">>,
) {
  const removed = new Set(deleting.map((file) => `${file.drive}:${file.path}`));
  for (const { drive, path } of upserts) {
    const segments = path.split("/");
    const ancestors = segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join("/"));
    const blockingFile = (yield* Effect.forEach(ancestors, (ancestor) => driveFile(authorId, drive, ancestor), { concurrency: "unbounded" }))
      .find((file) => file && !removed.has(`${drive}:${file.path}`));
    const nested = (yield* dbRead((db) => db
      .query("driveFiles")
      .withIndex("by_author_drive_path", (q) => q.eq("authorId", authorId).eq("drive", drive).gte("path", `${path}/`).lt("path", `${path}0`))
      .collect()))
      .some((file) => !removed.has(`${drive}:${file.path}`));
    if (blockingFile || nested) {
      return yield* new ClientError({
        code: "DRIVE_PATH_CONFLICT",
        message: blockingFile
          ? `${blockingFile.path} is a file, so ${path} cannot be saved inside it.`
          : `${path} is a folder in Drive, so a file cannot use that name.`,
      });
    }
  }
});

export const commitDriveChanges = Effect.fnUntraced(function* (options: {
  authorId: string;
  upserts: ReadonlyArray<DriveUpsert>;
  deletes: ReadonlyArray<DriveDelete>;
  threadId?: string;
  restored?: boolean;
  now: number;
}) {
  const { authorId, now } = options;
  const { upserts, deletes, conflicts, delta, usedBytes, fits } = yield* planDriveChanges(authorId, options.upserts, options.deletes);
  if (!fits) return { status: "full" as const, usedBytes, conflicts };
  yield* requireNoPathCollisions(authorId, upserts.map(({ file }) => file), deletes);

  const version = (drive: string, path: string, action: Doc<"driveVersions">["action"], r2Key: string, sizeBytes: number) =>
    dbWrite((db) => db.insert("driveVersions", {
      authorId,
      drive,
      path,
      action,
      r2Key,
      sizeBytes,
      ...(options.threadId ? { threadId: options.threadId } : {}),
      createdAt: now,
    }));

  for (const { file, existing } of upserts) {
    const fields = {
      r2Key: file.r2Key,
      sizeBytes: file.sizeBytes,
      contentType: file.contentType,
      skillName: file.skillName,
      skillDescription: file.skillDescription,
      updatedByThreadId: options.threadId,
      updatedAt: now,
    };
    const outgoingUnversioned = existing && existing.r2Key !== file.r2Key && !(yield* dbRead((db) => db
      .query("driveVersions")
      .withIndex("by_r2_key", (q) => q.eq("r2Key", existing.r2Key))
      .first()));
    if (outgoingUnversioned) yield* version(file.drive, file.path, "replaced", existing.r2Key, existing.sizeBytes);
    if (existing) yield* dbWrite((db) => db.patch(existing._id, fields));
    else yield* dbWrite((db) => db.insert("driveFiles", { authorId, drive: file.drive, path: file.path, ...fields, createdAt: now }));
    yield* version(file.drive, file.path, options.restored ? "restored" : existing ? "updated" : "created", file.r2Key, file.sizeBytes);
  }
  for (const file of deletes) {
    yield* dbWrite((db) => db.delete(file._id));
    yield* version(file.drive, file.path, "deleted", file.r2Key, file.sizeBytes);
  }
  return { status: "saved" as const, usedBytes: usedBytes + delta, conflicts };
});

export const isDriveObjectReferenced = Effect.fnUntraced(function* (key: string) {
  const [file, version] = yield* Effect.all([
    dbRead((db) => db.query("driveFiles").withIndex("by_r2_key", (q) => q.eq("r2Key", key)).first()),
    dbRead((db) => db.query("driveVersions").withIndex("by_r2_key", (q) => q.eq("r2Key", key)).first()),
  ], { concurrency: "unbounded" });
  return Boolean(file || version);
});

export const deleteDriveRow = Effect.fnUntraced(function* (row: Doc<"driveFiles" | "driveVersions">) {
  yield* dbWrite((db) => db.delete(row._id));
  if (yield* isDriveObjectReferenced(row.r2Key)) return 0;
  yield* deleteR2Objects([row.r2Key]);
  return 1;
});

export const deleteDriveData = Effect.fnUntraced(function* (authorId: string, drive: string) {
  const [files, versions] = yield* Effect.all([
    dbRead((db) => db.query("driveFiles").withIndex("by_author_drive_path", (q) => q.eq("authorId", authorId).eq("drive", drive)).collect()),
    dbRead((db) => db.query("driveVersions").withIndex("by_author_drive_created", (q) => q.eq("authorId", authorId).eq("drive", drive)).collect()),
  ], { concurrency: "unbounded" });
  yield* Effect.forEach([...files, ...versions], (row) => dbWrite((db) => db.delete(row._id)), { concurrency: "unbounded", discard: true });
  const keys = Array.from(new Set([...files, ...versions].map((row) => row.r2Key)));
  const orphaned = yield* Effect.filter(keys, (key) => Effect.map(isDriveObjectReferenced(key), (referenced) => !referenced), {
    concurrency: "unbounded",
  });
  yield* deleteR2Objects(orphaned);
});
