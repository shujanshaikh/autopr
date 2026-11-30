import { pilotDriveId, type DriveScope } from "@autopr/shared/drive";
import { SKILL_FILE } from "@autopr/shared/skills";
import { ConvexError } from "convex/values";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { deleteR2Objects } from "./r2";

export const DRIVE_QUOTA_BYTES = 50 * 1024 * 1024;
export const DRIVE_UPLOAD_LIMIT_BYTES = 32 * 1024 * 1024;
export const DRIVE_HISTORY_MS = 24 * 60 * 60 * 1000;
export const DRIVE_TEXT_LIMIT_BYTES = 1024 * 1024;
export const DRIVE_FULL = "DRIVE_FULL";
export const PERSONAL_DRIVE = "personal";

const MAX_PATH_CHARS = 512;
const MAX_SEGMENT_CHARS = 255;

type DbCtx = Pick<QueryCtx, "db">;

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

export function requireDrivePath(input: string) {
  const path = normalizeDrivePath(input);
  if (!path) throw new ConvexError({ code: "INVALID_DRIVE_PATH", message: `"${input}" is not a valid Drive path.` });
  return path;
}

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

export async function driveUsage(ctx: DbCtx, authorId: string) {
  const files = await ctx.db.query("driveFiles").withIndex("by_author_drive_path", (q) => q.eq("authorId", authorId)).collect();
  return files.reduce((total, file) => total + file.sizeBytes, 0);
}

export function driveFile(ctx: DbCtx, authorId: string, drive: string, path: string) {
  return ctx.db
    .query("driveFiles")
    .withIndex("by_author_drive_path", (q) => q.eq("authorId", authorId).eq("drive", drive).eq("path", path))
    .unique();
}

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

export async function planDriveChanges<File extends { drive: string; path: string; sizeBytes: number; baseKey?: string | null }>(
  ctx: DbCtx,
  authorId: string,
  upserts: ReadonlyArray<File>,
  deletes: ReadonlyArray<DriveDelete>,
) {
  const candidates = await Promise.all(upserts.map(async (file) => ({
    file,
    existing: await driveFile(ctx, authorId, file.drive, file.path),
  })));
  const removals = await Promise.all(deletes.map(async (file) => ({
    file,
    existing: await driveFile(ctx, authorId, file.drive, file.path),
  })));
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
  const usedBytes = await driveUsage(ctx, authorId);
  return {
    upserts: planned,
    deletes: removed,
    conflicts,
    delta,
    usedBytes,
    fits: delta <= 0 || usedBytes + delta <= DRIVE_QUOTA_BYTES,
  };
}

async function requireNoPathCollisions(
  ctx: DbCtx,
  authorId: string,
  upserts: ReadonlyArray<{ drive: string; path: string }>,
  deleting: ReadonlyArray<Doc<"driveFiles">>,
) {
  const removed = new Set(deleting.map((file) => `${file.drive}:${file.path}`));
  for (const { drive, path } of upserts) {
    const segments = path.split("/");
    const ancestors = segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join("/"));
    const blockingFile = (await Promise.all(ancestors.map((ancestor) => driveFile(ctx, authorId, drive, ancestor))))
      .find((file) => file && !removed.has(`${drive}:${file.path}`));
    const nested = (await ctx.db
      .query("driveFiles")
      .withIndex("by_author_drive_path", (q) => q.eq("authorId", authorId).eq("drive", drive).gte("path", `${path}/`).lt("path", `${path}0`))
      .collect())
      .some((file) => !removed.has(`${drive}:${file.path}`));
    if (blockingFile || nested) {
      throw new ConvexError({
        code: "DRIVE_PATH_CONFLICT",
        message: blockingFile
          ? `${blockingFile.path} is a file, so ${path} cannot be saved inside it.`
          : `${path} is a folder in Drive, so a file cannot use that name.`,
      });
    }
  }
}

export async function commitDriveChanges(
  ctx: MutationCtx,
  options: {
    authorId: string;
    upserts: ReadonlyArray<DriveUpsert>;
    deletes: ReadonlyArray<DriveDelete>;
    threadId?: string;
    restored?: boolean;
    now: number;
  },
) {
  const { authorId, now } = options;
  const { upserts, deletes, conflicts, delta, usedBytes, fits } = await planDriveChanges(ctx, authorId, options.upserts, options.deletes);
  if (!fits) return { status: "full" as const, usedBytes, conflicts };
  await requireNoPathCollisions(ctx, authorId, upserts.map(({ file }) => file), deletes);

  const version = (drive: string, path: string, action: Doc<"driveVersions">["action"], r2Key: string, sizeBytes: number) =>
    ctx.db.insert("driveVersions", {
      authorId,
      drive,
      path,
      action,
      r2Key,
      sizeBytes,
      ...(options.threadId ? { threadId: options.threadId } : {}),
      createdAt: now,
    });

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
    const outgoingUnversioned = existing && existing.r2Key !== file.r2Key && !await ctx.db
      .query("driveVersions")
      .withIndex("by_r2_key", (q) => q.eq("r2Key", existing.r2Key))
      .first();
    if (outgoingUnversioned) await version(file.drive, file.path, "replaced", existing.r2Key, existing.sizeBytes);
    if (existing) await ctx.db.patch(existing._id, fields);
    else await ctx.db.insert("driveFiles", { authorId, drive: file.drive, path: file.path, ...fields, createdAt: now });
    await version(file.drive, file.path, options.restored ? "restored" : existing ? "updated" : "created", file.r2Key, file.sizeBytes);
  }
  for (const file of deletes) {
    await ctx.db.delete(file._id);
    await version(file.drive, file.path, "deleted", file.r2Key, file.sizeBytes);
  }
  return { status: "saved" as const, usedBytes: usedBytes + delta, conflicts };
}

export async function isDriveObjectReferenced(ctx: DbCtx, key: string) {
  const [file, version] = await Promise.all([
    ctx.db.query("driveFiles").withIndex("by_r2_key", (q) => q.eq("r2Key", key)).first(),
    ctx.db.query("driveVersions").withIndex("by_r2_key", (q) => q.eq("r2Key", key)).first(),
  ]);
  return Boolean(file || version);
}

export async function deleteDriveData(ctx: MutationCtx, authorId: string, drive: string) {
  const [files, versions] = await Promise.all([
    ctx.db.query("driveFiles").withIndex("by_author_drive_path", (q) => q.eq("authorId", authorId).eq("drive", drive)).collect(),
    ctx.db.query("driveVersions").withIndex("by_author_drive_created", (q) => q.eq("authorId", authorId).eq("drive", drive)).collect(),
  ]);
  await Promise.all([...files, ...versions].map((row) => ctx.db.delete(row._id)));
  const keys = Array.from(new Set([...files, ...versions].map((row) => row.r2Key)));
  const orphaned = (await Promise.all(keys.map(async (key) => await isDriveObjectReferenced(ctx, key) ? [] : [key]))).flat();
  await deleteR2Objects(ctx, orphaned);
}
