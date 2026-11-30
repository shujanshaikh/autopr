import { digestNeedsYou, PILOT_DIGEST_FILE, type PilotRole } from "@autopr/shared/pilot";
import { DRIVE_SCOPES, type DriveScope } from "@autopr/shared/drive";
import { clampSkillDescription, mergeSkills, parseSkillFrontmatter, type Skill } from "@autopr/shared/skills";
import { ConvexError, v } from "convex/values";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import {
  hashAgentPersistenceToken,
  requireAgentPersistenceGrant,
  requireAgentSessionPersistenceGrant,
} from "./lib/agentPersistence";
import { findOwnedProject, findOwnedThread, requireUserId } from "./lib/auth";
import { pilotDriveOwner, findPilot } from "./lib/pilot";
import {
  commitDriveChanges,
  DRIVE_FULL,
  DRIVE_HISTORY_MS,
  DRIVE_QUOTA_BYTES,
  DRIVE_TEXT_LIMIT_BYTES,
  DRIVE_UPLOAD_LIMIT_BYTES,
  drivePilotThreadId,
  driveFile,
  driveObjectKey,
  driveProjectId,
  driveSkillName,
  driveUsage,
  isDriveId,
  isDriveObjectKeyFor,
  isDriveObjectReferenced,
  normalizeDrivePath,
  PERSONAL_DRIVE,
  planDriveChanges,
  pilotDrive,
  projectDrive,
  requireDrivePath,
  scopeDrive,
} from "./lib/drive";
import { repoSkillValidator } from "./lib/driveValidators";
import { deleteR2Objects, r2, r2ActionCtx, SIGNED_URL_TTL_SECONDS } from "./lib/r2";

const scopeValidator = v.union(...DRIVE_SCOPES.map((scope) => v.literal(scope)));
const agentGrantArgs = {
  threadId: v.string(),
  persistenceToken: v.string(),
  assistantMessageId: v.optional(v.string()),
};
const upsertValidator = v.object({
  drive: v.string(),
  path: v.string(),
  r2Key: v.string(),
  sizeBytes: v.number(),
  contentType: v.optional(v.string()),
  skillName: v.optional(v.string()),
  skillDescription: v.optional(v.string()),
  baseKey: v.optional(v.union(v.string(), v.null())),
});
const fileRefValidator = v.object({ drive: v.string(), path: v.string(), baseKey: v.optional(v.string()) });

type DbCtx = Pick<QueryCtx, "db">;
type AgentGrant = { authorId: string; projectId: string; threadId: string; pilotThreadId?: string; pilotRole?: PilotRole };

async function canUseDrive(ctx: DbCtx, authorId: string, drive: string) {
  if (!isDriveId(drive)) return false;
  const pilotThreadId = drivePilotThreadId(drive);
  if (pilotThreadId) return Boolean(await findPilot(ctx, pilotThreadId, authorId));
  const projectId = driveProjectId(drive);
  return !projectId || Boolean(await findOwnedProject(ctx, projectId, authorId));
}

async function requireDrive(ctx: DbCtx & { auth: QueryCtx["auth"] }, drive: string) {
  const authorId = await requireUserId(ctx);
  if (!await canUseDrive(ctx, authorId, drive)) throw new ConvexError({ code: "UNAUTHORIZED" });
  return authorId;
}

function fullError(usedBytes: number) {
  return new ConvexError({
    code: DRIVE_FULL,
    message: `Drive is full: ${usedBytes} of ${DRIVE_QUOTA_BYTES} bytes are used. Delete files to free space.`,
  });
}

function contentTypeFor(path: string) {
  if (/\.(md|markdown|mdx)$/i.test(path)) return "text/markdown; charset=utf-8";
  if (/\.json$/i.test(path)) return "application/json";
  return "text/plain; charset=utf-8";
}

function skillFields(path: string, text: string | undefined) {
  const skillName = driveSkillName(path);
  if (!skillName) return {};
  const description = clampSkillDescription(text === undefined ? undefined : parseSkillFrontmatter(text).description);
  return { skillName, ...(description ? { skillDescription: description } : {}) };
}

async function objectText(key: string) {
  const response = await fetch(await r2.getUrl(key, { expiresIn: 60 }));
  if (!response.ok) throw new ConvexError({ code: "DRIVE_READ_FAILED", message: `Could not read the file (${response.status}).` });
  return new Uint8Array(await response.arrayBuffer());
}

async function stagedUpsert(ctx: ActionCtx, authorId: string, drive: string, path: string, key: string) {
  if (!isDriveObjectKeyFor(authorId, key)) throw new ConvexError({ code: "UNAUTHORIZED" });
  await r2.syncMetadata(r2ActionCtx(ctx), key);
  const metadata = await r2.getMetadata(r2ActionCtx(ctx), key);
  if (!metadata || metadata.size === undefined) {
    throw new ConvexError({ code: "DRIVE_UPLOAD_MISSING", message: `The upload for ${path} was not found.` });
  }
  const text = driveSkillName(path) ? new TextDecoder().decode(await objectText(key)) : undefined;
  return {
    drive,
    path,
    r2Key: key,
    sizeBytes: metadata.size,
    ...(metadata.contentType ? { contentType: metadata.contentType } : {}),
    ...skillFields(path, text),
  };
}

const MAX_COUNTED_NEEDS_YOU = 99;

async function refreshChangedDigests(ctx: MutationCtx, authorId: string, files: ReadonlyArray<{ drive: string; path: string }>) {
  const drives = new Set(files.flatMap((file) =>
    file.path === PILOT_DIGEST_FILE && drivePilotThreadId(file.drive) ? [file.drive] : []));
  for (const drive of drives) await ctx.scheduler.runAfter(0, internal.drive.refreshPilotDigestInternal, { authorId, drive });
}

async function discardStaged(ctx: ActionCtx, keys: string[]) {
  const orphaned = await ctx.runQuery(internal.drive.unreferencedKeysInternal, { keys });
  await Promise.all(orphaned.map((key) => r2.deleteObject(r2ActionCtx(ctx), key)));
}

async function agentGrant(ctx: ActionCtx, args: { threadId: string; persistenceToken: string; assistantMessageId?: string }): Promise<AgentGrant> {
  return await ctx.runQuery(internal.drive.agentGrantInternal, {
    threadId: args.threadId,
    tokenHash: await hashAgentPersistenceToken(args.persistenceToken),
    assistantMessageId: args.assistantMessageId,
  });
}

export const overview = query({
  args: {},
  handler: async (ctx) => {
    const authorId = await requireUserId(ctx);
    const projects = await ctx.db.query("projects").withIndex("by_author", (q) => q.eq("authorId", authorId)).collect();
    const pilots = (await ctx.db.query("threads").withIndex("by_author", (q) => q.eq("authorId", authorId)).collect())
      .filter((thread) => thread.pilot);
    return {
      usedBytes: await driveUsage(ctx, authorId),
      quotaBytes: DRIVE_QUOTA_BYTES,
      uploadLimitBytes: DRIVE_UPLOAD_LIMIT_BYTES,
      drives: [
        { drive: PERSONAL_DRIVE, label: "Personal", description: "Your threads in every project." },
        ...projects
          .sort((left, right) => left.repoFullName.localeCompare(right.repoFullName))
          .map((project) => ({
            drive: projectDrive(project.projectId),
            label: project.repoFullName,
            description: "Your threads in this project.",
          })),
        ...pilots
          .sort((left, right) => left.title.localeCompare(right.title))
          .map((pilot) => ({
            drive: pilotDrive(pilot.threadId),
            label: `Pilot ${pilot.title}`,
            description: "This Pilot and its crew: plan, rules, digest, and reports.",
          })),
      ],
    };
  },
});

export const files = query({
  args: { drive: v.string() },
  handler: async (ctx, args) => {
    const authorId = await requireDrive(ctx, args.drive);
    const rows = await ctx.db
      .query("driveFiles")
      .withIndex("by_author_drive_path", (q) => q.eq("authorId", authorId).eq("drive", args.drive))
      .collect();
    return rows.map(({ path, sizeBytes, contentType, skillName, skillDescription, updatedAt, updatedByThreadId }) =>
      ({ path, sizeBytes, contentType, skillName, skillDescription, updatedAt, updatedByThreadId }));
  },
});

export const history = query({
  args: { drive: v.string() },
  handler: async (ctx, args) => {
    const authorId = await requireDrive(ctx, args.drive);
    const versions = await ctx.db
      .query("driveVersions")
      .withIndex("by_author_drive_created", (q) =>
        q.eq("authorId", authorId).eq("drive", args.drive).gt("createdAt", Date.now() - DRIVE_HISTORY_MS))
      .order("desc")
      .take(200);
    const threadIds = Array.from(new Set(versions.flatMap((version) => version.threadId ? [version.threadId] : [])));
    const threads = new Map((await Promise.all(threadIds.map((threadId) => findOwnedThread(ctx, threadId, authorId))))
      .flatMap((thread) => thread ? [[thread.threadId, thread] as const] : []));
    return versions.map((version) => {
      const thread = version.threadId ? threads.get(version.threadId) : undefined;
      return {
        versionId: version._id,
        path: version.path,
        action: version.action,
        sizeBytes: version.sizeBytes,
        createdAt: version.createdAt,
        thread: thread ? { threadId: thread.threadId, projectId: thread.projectId, title: thread.title } : undefined,
      };
    });
  },
});

export const skills = query({
  args: { projectId: v.string() },
  handler: async (ctx, args): Promise<Skill[]> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    const project = await findOwnedProject(ctx, args.projectId, identity.subject);
    if (!project) return [];
    const driveSkills = async (drive: string) => (await ctx.db
      .query("driveFiles")
      .withIndex("by_author_drive_path", (q) => q.eq("authorId", identity.subject).eq("drive", drive).gte("path", "skills/").lt("path", "skills0"))
      .collect())
      .flatMap((file): Skill[] => file.skillName ? [{
        name: file.skillName,
        path: file.path,
        source: "drive",
        ...(file.skillDescription ? { description: file.skillDescription } : {}),
      }] : []);
    return mergeSkills(
      (project.repoSkills ?? []).map((skill) => ({ ...skill, source: "repository" as const })),
      await driveSkills(projectDrive(project.projectId)),
      await driveSkills(PERSONAL_DRIVE),
    );
  },
});

export const generateUploadUrl = mutation({
  args: { drive: v.string(), path: v.string(), sizeBytes: v.number() },
  handler: async (ctx, args) => {
    const authorId = await requireDrive(ctx, args.drive);
    const path = requireDrivePath(args.path);
    const existing = await driveFile(ctx, authorId, args.drive, path);
    const usedBytes = await driveUsage(ctx, authorId);
    if (args.sizeBytes > DRIVE_UPLOAD_LIMIT_BYTES) {
      throw new ConvexError({ code: "DRIVE_UPLOAD_TOO_LARGE", message: "Each upload can be up to 32 MB." });
    }
    if (usedBytes + args.sizeBytes - (existing?.sizeBytes ?? 0) > DRIVE_QUOTA_BYTES) throw fullError(usedBytes);
    return await r2.generateUploadUrl(driveObjectKey(authorId, crypto.randomUUID()));
  },
});

export const commitUpload = action({
  args: { drive: v.string(), path: v.string(), key: v.string() },
  handler: async (ctx, args): Promise<null> => {
    const authorId = await ctx.runQuery(internal.drive.requireDriveInternal, { drive: args.drive });
    const path = requireDrivePath(args.path);
    const upsert = await stagedUpsert(ctx, authorId, args.drive, path, args.key);
    const result = await ctx.runMutation(internal.drive.commitInternal, { authorId, upserts: [upsert], deletes: [] });
    if (result.status === "full") {
      await discardStaged(ctx, [args.key]);
      throw fullError(result.usedBytes);
    }
    return null;
  },
});

export const readText = action({
  args: { drive: v.string(), path: v.string() },
  handler: async (ctx, args): Promise<{ text: string }> => {
    const file = await ctx.runQuery(internal.drive.fileInternal, { drive: args.drive, path: args.path });
    if (file.sizeBytes > DRIVE_TEXT_LIMIT_BYTES) {
      throw new ConvexError({ code: "DRIVE_FILE_TOO_LARGE", message: "This file is too large to edit here. Download it instead." });
    }
    try {
      return { text: new TextDecoder("utf-8", { fatal: true }).decode(await objectText(file.r2Key)) };
    } catch (error) {
      if (error instanceof ConvexError) throw error;
      throw new ConvexError({ code: "DRIVE_FILE_BINARY", message: "This file is not text. Download it instead." });
    }
  },
});

export const saveText = action({
  args: { drive: v.string(), path: v.string(), content: v.string() },
  handler: async (ctx, args): Promise<null> => {
    const authorId = await ctx.runQuery(internal.drive.requireDriveInternal, { drive: args.drive });
    const path = requireDrivePath(args.path);
    const bytes = new TextEncoder().encode(args.content);
    const key = driveObjectKey(authorId, crypto.randomUUID());
    const contentType = contentTypeFor(path);
    await r2.store(r2ActionCtx(ctx), bytes, { key, type: contentType });
    const result = await ctx.runMutation(internal.drive.commitInternal, {
      authorId,
      upserts: [{ drive: args.drive, path, r2Key: key, sizeBytes: bytes.byteLength, contentType, ...skillFields(path, args.content) }],
      deletes: [],
    });
    if (result.status === "full") {
      await discardStaged(ctx, [key]);
      throw fullError(result.usedBytes);
    }
    return null;
  },
});

export const downloadUrl = action({
  args: { drive: v.string(), path: v.string() },
  handler: async (ctx, args): Promise<string> => {
    const file = await ctx.runQuery(internal.drive.fileInternal, { drive: args.drive, path: args.path });
    return await r2.getUrl(file.r2Key, { expiresIn: SIGNED_URL_TTL_SECONDS });
  },
});

export const remove = mutation({
  args: { drive: v.string(), path: v.string(), folder: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const authorId = await requireDrive(ctx, args.drive);
    const path = requireDrivePath(args.path);
    const targets = args.folder
      ? await ctx.db
        .query("driveFiles")
        .withIndex("by_author_drive_path", (q) =>
          q.eq("authorId", authorId).eq("drive", args.drive).gte("path", `${path}/`).lt("path", `${path}0`))
        .collect()
      : [await driveFile(ctx, authorId, args.drive, path)].filter((file): file is Doc<"driveFiles"> => file !== null);
    await commitDriveChanges(ctx, {
      authorId,
      upserts: [],
      deletes: targets.map((file) => ({ drive: file.drive, path: file.path })),
      now: Date.now(),
    });
    await refreshChangedDigests(ctx, authorId, targets);
    return targets.length;
  },
});

export const restore = mutation({
  args: { versionId: v.id("driveVersions") },
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const version = await ctx.db.get(args.versionId);
    if (
      !version ||
      version.authorId !== authorId ||
      version.createdAt < Date.now() - DRIVE_HISTORY_MS ||
      !await canUseDrive(ctx, authorId, version.drive)
    ) {
      throw new ConvexError({ code: "NOT_FOUND" });
    }
    const current = await driveFile(ctx, authorId, version.drive, version.path);
    const result = await commitDriveChanges(ctx, {
      authorId,
      upserts: [{
        drive: version.drive,
        path: version.path,
        r2Key: version.r2Key,
        sizeBytes: version.sizeBytes,
        ...(current?.r2Key === version.r2Key ? { contentType: current.contentType } : {}),
        ...(driveSkillName(version.path) ? { skillName: driveSkillName(version.path) } : {}),
      }],
      deletes: [],
      restored: true,
      now: Date.now(),
    });
    if (result.status === "full") throw fullError(result.usedBytes);
    await refreshChangedDigests(ctx, authorId, [version]);
    if (driveSkillName(version.path)) await ctx.scheduler.runAfter(0, internal.drive.refreshSkillInternal, {
      authorId,
      drive: version.drive,
      path: version.path,
    });
    return null;
  },
});

export const dismissFull = mutation({
  args: { threadId: v.string() },
  handler: async (ctx, args) => {
    const thread = await findOwnedThread(ctx, args.threadId, await requireUserId(ctx));
    if (thread?.driveFullAt) await ctx.db.patch(thread._id, { driveFullAt: undefined });
    return null;
  },
});

export const refreshSkillInternal = internalAction({
  args: { authorId: v.string(), drive: v.string(), path: v.string() },
  handler: async (ctx, args): Promise<null> => {
    const file = await ctx.runQuery(internal.drive.fileForAuthorInternal, args);
    if (!file) return null;
    const fields = skillFields(file.path, new TextDecoder().decode(await objectText(file.r2Key)));
    await ctx.runMutation(internal.drive.setSkillFieldsInternal, { fileId: file._id, r2Key: file.r2Key, ...fields });
    return null;
  },
});

export const refreshPilotDigestInternal = internalAction({
  args: { authorId: v.string(), drive: v.string() },
  handler: async (ctx, args): Promise<null> => {
    const pilotThreadId = drivePilotThreadId(args.drive);
    if (!pilotThreadId) return null;
    const file = await ctx.runQuery(internal.drive.fileForAuthorInternal, { ...args, path: PILOT_DIGEST_FILE });
    const needsYou = file
      ? digestNeedsYou(new TextDecoder().decode(await objectText(file.r2Key)), MAX_COUNTED_NEEDS_YOU).length
      : 0;
    await ctx.runMutation(internal.pilots.setNeedsYouInternal, {
      authorId: args.authorId,
      pilotThreadId,
      needsYou,
      digestKey: file?.r2Key ?? null,
    });
    return null;
  },
});

export const fileForAuthorInternal = internalQuery({
  args: { authorId: v.string(), drive: v.string(), path: v.string() },
  handler: async (ctx, args) => await driveFile(ctx, args.authorId, args.drive, args.path),
});

export const setSkillFieldsInternal = internalMutation({
  args: { fileId: v.id("driveFiles"), r2Key: v.string(), skillName: v.optional(v.string()), skillDescription: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const file = await ctx.db.get(args.fileId);
    if (file?.r2Key === args.r2Key) await ctx.db.patch(file._id, { skillName: args.skillName, skillDescription: args.skillDescription });
    return null;
  },
});

export const requireDriveInternal = internalQuery({
  args: { drive: v.string() },
  handler: async (ctx, args) => await requireDrive(ctx, args.drive),
});

export const fileInternal = internalQuery({
  args: { drive: v.string(), path: v.string() },
  handler: async (ctx, args) => {
    const authorId = await requireDrive(ctx, args.drive);
    const file = await driveFile(ctx, authorId, args.drive, requireDrivePath(args.path));
    if (!file) throw new ConvexError({ code: "NOT_FOUND" });
    return file;
  },
});

export const unreferencedKeysInternal = internalQuery({
  args: { keys: v.array(v.string()) },
  handler: async (ctx, args): Promise<string[]> =>
    (await Promise.all(args.keys.map(async (key) => await isDriveObjectReferenced(ctx, key) ? [] : [key]))).flat(),
});

export const commitInternal = internalMutation({
  args: {
    authorId: v.string(),
    threadId: v.optional(v.string()),
    upserts: v.array(upsertValidator),
    deletes: v.array(fileRefValidator),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    for (const drive of new Set(args.upserts.map((file) => file.drive))) {
      if (!await canUseDrive(ctx, args.authorId, drive)) throw new ConvexError({ code: "UNAUTHORIZED" });
    }
    const result = await commitDriveChanges(ctx, { ...args, now });
    if (result.status === "saved") await refreshChangedDigests(ctx, args.authorId, [...args.upserts, ...args.deletes]);
    if (args.threadId) {
      const thread = await findOwnedThread(ctx, args.threadId, args.authorId);
      const driveFullAt = result.status === "full" ? now : undefined;
      if (thread && thread.driveFullAt !== driveFullAt) await ctx.db.patch(thread._id, { driveFullAt });
    }
    return result;
  },
});

export const agentGrantInternal = internalQuery({
  args: { threadId: v.string(), tokenHash: v.string(), assistantMessageId: v.optional(v.string()) },
  handler: async (ctx, args): Promise<AgentGrant> => {
    const { thread } = args.assistantMessageId
      ? await requireAgentPersistenceGrant(ctx, { ...args, assistantMessageId: args.assistantMessageId })
      : await requireAgentSessionPersistenceGrant(ctx, args);
    const pilot = await pilotDriveOwner(ctx, thread);
    return {
      authorId: thread.authorId,
      projectId: thread.projectId,
      threadId: thread.threadId,
      ...(pilot ? { pilotThreadId: pilot.pilotThreadId, pilotRole: pilot.role } : {}),
    };
  },
});

export const agentFilesInternal = internalQuery({
  args: { authorId: v.string(), projectId: v.string(), pilotThreadId: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ files: Array<{ scope: DriveScope; path: string; key: string; sizeBytes: number }>; usedBytes: number }> => {
    const scoped = await Promise.all(DRIVE_SCOPES.map(async (scope) => {
      const drive = scopeDrive(scope, args);
      if (!drive) return [];
      return (await ctx.db
        .query("driveFiles")
        .withIndex("by_author_drive_path", (q) => q.eq("authorId", args.authorId).eq("drive", drive))
        .collect()).map((file) => ({ scope, path: file.path, key: file.r2Key, sizeBytes: file.sizeBytes }));
    }));
    return { files: scoped.flat(), usedBytes: await driveUsage(ctx, args.authorId) };
  },
});

type AgentMountFile = { scope: DriveScope; path: string; key: string; url: string };

export const agentMount = action({
  args: agentGrantArgs,
  handler: async (ctx, args): Promise<{
    usedBytes: number;
    quotaBytes: number;
    pilotRole?: PilotRole;
    files: AgentMountFile[];
  }> => {
    const grant = await agentGrant(ctx, args);
    const { files, usedBytes } = await ctx.runQuery(internal.drive.agentFilesInternal, {
      authorId: grant.authorId,
      projectId: grant.projectId,
      pilotThreadId: grant.pilotThreadId,
    });
    return {
      usedBytes,
      quotaBytes: DRIVE_QUOTA_BYTES,
      ...(grant.pilotRole ? { pilotRole: grant.pilotRole } : {}),
      files: await Promise.all(files.map(async ({ scope, path, key }) => ({
        scope,
        path,
        key,
        url: await r2.getUrl(key, { expiresIn: SIGNED_URL_TTL_SECONDS }),
      }))),
    };
  },
});

export const agentPrepareUploads = action({
  args: {
    ...agentGrantArgs,
    files: v.array(v.object({ scope: scopeValidator, path: v.string(), sizeBytes: v.number(), baseKey: v.optional(v.string()) })),
    deletes: v.array(v.object({ scope: scopeValidator, path: v.string(), baseKey: v.string() })),
  },
  handler: async (ctx, args): Promise<
    | { status: "full"; usedBytes: number }
    | { status: "ready"; uploads: Array<{ scope: DriveScope; path: string; key: string; url: string }> }
  > => {
    const grant = await agentGrant(ctx, args);
    const drive = (scope: DriveScope) => scopeDrive(scope, grant);
    const files = args.files.filter((file) => drive(file.scope) && normalizeDrivePath(file.path) === file.path);
    const plan = await ctx.runMutation(internal.drive.planAgentChangesInternal, {
      authorId: grant.authorId,
      threadId: grant.threadId,
      upserts: files.map((file) => ({
        drive: drive(file.scope)!,
        path: file.path,
        sizeBytes: file.sizeBytes,
        baseKey: file.baseKey ?? null,
      })),
      deletes: args.deletes.flatMap((file) => {
        const target = drive(file.scope);
        return target ? [{ drive: target, path: file.path, baseKey: file.baseKey }] : [];
      }),
    });
    if (!plan.fits) return { status: "full", usedBytes: plan.usedBytes };
    return {
      status: "ready",
      uploads: await Promise.all(files.map(async ({ scope, path }) =>
        ({ scope, path, ...await r2.generateUploadUrl(driveObjectKey(grant.authorId, crypto.randomUUID())) }))),
    };
  },
});

export const planAgentChangesInternal = internalMutation({
  args: {
    authorId: v.string(),
    threadId: v.string(),
    upserts: v.array(v.object({ drive: v.string(), path: v.string(), sizeBytes: v.number(), baseKey: v.union(v.string(), v.null()) })),
    deletes: v.array(fileRefValidator),
  },
  handler: async (ctx, args) => {
    const plan = await planDriveChanges(ctx, args.authorId, args.upserts, args.deletes);
    if (!plan.fits) {
      const thread = await findOwnedThread(ctx, args.threadId, args.authorId);
      if (thread) await ctx.db.patch(thread._id, { driveFullAt: Date.now() });
    }
    return { fits: plan.fits, usedBytes: plan.usedBytes };
  },
});

export const agentCommit = action({
  args: {
    ...agentGrantArgs,
    upserts: v.array(v.object({ scope: scopeValidator, path: v.string(), key: v.string(), baseKey: v.optional(v.string()) })),
    deletes: v.array(v.object({ scope: scopeValidator, path: v.string(), baseKey: v.string() })),
  },
  handler: async (ctx, args): Promise<{
    status: "saved" | "full";
    usedBytes: number;
    conflicts: string[];
    unstagedKeys: string[];
    deletesApplied: boolean;
  }> => {
    const grant = await agentGrant(ctx, args);
    const drive = (scope: DriveScope) => scopeDrive(scope, grant);
    const requireScopeDrive = (scope: DriveScope) => {
      const target = drive(scope);
      if (!target) throw new ConvexError({ code: "UNAUTHORIZED" });
      return target;
    };
    const ownKeys = args.upserts.map((file) => file.key).filter((key) => isDriveObjectKeyFor(grant.authorId, key));
    try {
      const staged = await Promise.allSettled(args.upserts.map(async (file) => ({
        ...await stagedUpsert(ctx, grant.authorId, requireScopeDrive(file.scope), requireDrivePath(file.path), file.key),
        baseKey: file.baseKey ?? null,
      })));
      const deletesApplied = staged.every((result) => result.status === "fulfilled");
      const result = await ctx.runMutation(internal.drive.commitInternal, {
        authorId: grant.authorId,
        threadId: grant.threadId,
        upserts: staged.flatMap((result) => result.status === "fulfilled" ? [result.value] : []),
        deletes: deletesApplied
          ? args.deletes.flatMap((file) => {
            const path = normalizeDrivePath(file.path);
            const target = drive(file.scope);
            return path && target ? [{ drive: target, path, baseKey: file.baseKey }] : [];
          })
          : [],
      });
      return {
        ...result,
        unstagedKeys: args.upserts.flatMap((file, index) => staged[index]?.status === "fulfilled" ? [] : [file.key]),
        deletesApplied: result.status === "saved" && deletesApplied,
      };
    } finally {
      await discardStaged(ctx, ownKeys);
    }
  },
});

export const agentRecordSkills = action({
  args: { ...agentGrantArgs, skills: v.array(repoSkillValidator) },
  handler: async (ctx, args): Promise<null> => {
    const grant = await agentGrant(ctx, args);
    await ctx.runMutation(internal.drive.recordRepoSkillsInternal, {
      authorId: grant.authorId,
      projectId: grant.projectId,
      threadId: grant.threadId,
      skills: args.skills,
    });
    return null;
  },
});

export const recordRepoSkillsInternal = internalMutation({
  args: { authorId: v.string(), projectId: v.string(), threadId: v.string(), skills: v.array(repoSkillValidator) },
  handler: async (ctx, args) => {
    const project = await findOwnedProject(ctx, args.projectId, args.authorId);
    if (!project || JSON.stringify(project.repoSkills ?? []) === JSON.stringify(args.skills)) return null;
    await ctx.db.patch(project._id, { repoSkills: args.skills });
    return null;
  },
});

export const purgeExpiredVersionsInternal = internalMutation({
  args: {},
  handler: async (ctx) => {
    const expired = await ctx.db
      .query("driveVersions")
      .withIndex("by_created", (q) => q.lt("createdAt", Date.now() - DRIVE_HISTORY_MS))
      .take(200);
    await Promise.all(expired.map((version) => ctx.db.delete(version._id)));
    const keys = Array.from(new Set(expired.map((version) => version.r2Key)));
    const orphaned = (await Promise.all(keys.map(async (key) => await isDriveObjectReferenced(ctx, key) ? [] : [key]))).flat();
    await deleteR2Objects(ctx, orphaned);
    if (expired.length === 200) await ctx.scheduler.runAfter(0, internal.drive.purgeExpiredVersionsInternal, {});
    return null;
  },
});
