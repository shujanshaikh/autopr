import { digestNeedsYou, PILOT_DIGEST_FILE, type PilotRole } from "@autopr/shared/pilot";
import { DRIVE_SCOPES, type DriveScope } from "@autopr/shared/drive";
import { clampSkillDescription, mergeSkills, parseSkillFrontmatter, type Skill } from "@autopr/shared/skills";
import { ConvexError, v } from "convex/values";
import { Clock, Effect, Exit } from "effect";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, internalAction, internalMutation, internalQuery, mutation, type MutationCtx, query } from "./_generated/server";
import { runMutation, runQuery, withActionCtx } from "./lib/action";
import {
  hashAgentPersistenceToken,
  requireAgentPersistenceGrant,
} from "./lib/agentPersistence";
import { findOwnedProject, findOwnedThread, findOwnedThreads } from "./lib/auth";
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
import { deletionsOf } from "./lib/deletions";
import { ClientError, ConvexFailure } from "./lib/errors";
import {
  convexPromise,
  currentIdentity,
  currentUserId,
  dbRead,
  dbWrite,
  type MutationContext,
  runMutationHandler,
  runQueryHandler,
  withMutationCtx,
} from "./lib/functions";
import { deleteR2Objects, r2, r2ActionCtx, SIGNED_URL_TTL_SECONDS, signedR2Url } from "./lib/r2";
import { runDefaultAction } from "./lib/runtime";

const scopeValidator = v.union(...DRIVE_SCOPES.map((scope) => v.literal(scope)));
const agentGrantArgs = {
  threadId: v.string(),
  persistenceToken: v.string(),
  assistantMessageId: v.string(),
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

type AgentGrant = { authorId: string; projectId: string; threadId: string; pilotThreadId?: string; pilotRole?: PilotRole };

const canUseDrive = Effect.fnUntraced(function* (authorId: string, drive: string) {
  if (!isDriveId(drive)) return false;
  const pilotThreadId = drivePilotThreadId(drive);
  if (pilotThreadId) return Boolean(yield* findPilot(pilotThreadId, authorId));
  const projectId = driveProjectId(drive);
  return !projectId || Boolean(yield* findOwnedProject(projectId, authorId));
});

const requireDrive = Effect.fnUntraced(function* (drive: string) {
  const authorId = yield* currentUserId;
  if (!(yield* canUseDrive(authorId, drive))) return yield* new ClientError({ code: "UNAUTHORIZED" });
  return authorId;
});

function fullError(usedBytes: number) {
  return new ClientError({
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

const isClientFacing = (error: unknown) =>
  error instanceof ClientError || (error instanceof ConvexFailure && error.cause instanceof ConvexError);

const objectText = Effect.fnUntraced(function* (key: string) {
  const url = yield* signedR2Url(key, 60);
  const response = yield* convexPromise(() => fetch(url));
  if (!response.ok) {
    return yield* new ClientError({ code: "DRIVE_READ_FAILED", message: `Could not read the file (${response.status}).` });
  }
  return new Uint8Array(yield* convexPromise(() => response.arrayBuffer()));
});

const stagedUpsert = Effect.fnUntraced(function* (authorId: string, drive: string, path: string, key: string) {
  if (!isDriveObjectKeyFor(authorId, key)) return yield* new ClientError({ code: "UNAUTHORIZED" });
  yield* withActionCtx((ctx) => r2.syncMetadata(r2ActionCtx(ctx), key));
  const metadata = yield* withActionCtx((ctx) => r2.getMetadata(r2ActionCtx(ctx), key));
  if (!metadata || metadata.size === undefined) {
    return yield* new ClientError({ code: "DRIVE_UPLOAD_MISSING", message: `The upload for ${path} was not found.` });
  }
  const text = driveSkillName(path) ? new TextDecoder().decode(yield* objectText(key)) : undefined;
  return {
    drive,
    path,
    r2Key: key,
    sizeBytes: metadata.size,
    ...(metadata.contentType ? { contentType: metadata.contentType } : {}),
    ...skillFields(path, text),
  };
});

const MAX_COUNTED_NEEDS_YOU = 99;

const schedule = (evaluate: (ctx: MutationCtx) => Promise<unknown>): Effect.Effect<void, ConvexFailure, MutationContext> =>
  Effect.asVoid(withMutationCtx(evaluate));

const refreshChangedDigests = Effect.fnUntraced(function* (authorId: string, files: ReadonlyArray<{ drive: string; path: string }>) {
  const drives = new Set(files.flatMap((file) =>
    file.path === PILOT_DIGEST_FILE && drivePilotThreadId(file.drive) ? [file.drive] : []));
  for (const drive of drives) {
    yield* schedule((ctx): Promise<unknown> => ctx.scheduler.runAfter(0, internal.drive.refreshPilotDigestInternal, { authorId, drive }));
  }
});

const discardStaged = Effect.fnUntraced(function* (keys: string[]) {
  const orphaned = yield* runQuery(internal.drive.unreferencedKeysInternal, { keys });
  yield* Effect.forEach(orphaned, (key) => withActionCtx((ctx) => r2.deleteObject(r2ActionCtx(ctx), key)), {
    concurrency: "unbounded",
    discard: true,
  });
});

const agentGrant = Effect.fnUntraced(function* (args: { threadId: string; persistenceToken: string; assistantMessageId: string }) {
  const tokenHash = yield* hashAgentPersistenceToken(args.persistenceToken);
  const grant: AgentGrant = yield* runQuery(internal.drive.agentGrantInternal, {
    threadId: args.threadId,
    tokenHash,
    assistantMessageId: args.assistantMessageId,
  });
  return grant;
});

const unreferencedKeys = (keys: ReadonlyArray<string>) =>
  Effect.filter(keys, (key) => Effect.map(isDriveObjectReferenced(key), (referenced) => !referenced), { concurrency: "unbounded" });

export const overview = query({
  args: {},
  handler: (ctx) => runQueryHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const projects = yield* dbRead((db) => db.query("projects").withIndex("by_author", (q) => q.eq("authorId", authorId)).collect());
    const isDeleted = yield* deletionsOf(authorId);
    const pilots = yield* dbRead((db) => db
      .query("threads")
      .withIndex("by_author_pilot", (q) => q.eq("authorId", authorId).gte("pilot.face", ""))
      .collect());
    return {
      usedBytes: yield* driveUsage(authorId),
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
          .filter((pilot) => !isDeleted(pilot))
          .sort((left, right) => left.title.localeCompare(right.title) || left._creationTime - right._creationTime)
          .map((pilot) => ({
            drive: pilotDrive(pilot.threadId),
            label: `Pilot ${pilot.title}`,
            description: "This Pilot and its crew: plan, rules, digest, and reports.",
          })),
      ],
    };
  })),
});

export const files = query({
  args: { drive: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const authorId = yield* requireDrive(args.drive);
    const rows = yield* dbRead((db) => db
      .query("driveFiles")
      .withIndex("by_author_drive_path", (q) => q.eq("authorId", authorId).eq("drive", args.drive))
      .collect());
    return rows.map(({ path, sizeBytes, contentType, skillName, skillDescription, updatedAt, updatedByThreadId }) =>
      ({ path, sizeBytes, contentType, skillName, skillDescription, updatedAt, updatedByThreadId }));
  })),
});

export const history = query({
  args: { drive: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const authorId = yield* requireDrive(args.drive);
    const since = (yield* Clock.currentTimeMillis) - DRIVE_HISTORY_MS;
    const versions = yield* dbRead((db) => db
      .query("driveVersions")
      .withIndex("by_author_drive_created", (q) => q.eq("authorId", authorId).eq("drive", args.drive).gt("createdAt", since))
      .order("desc")
      .take(200));
    const threadIds = Array.from(new Set(versions.flatMap((version) => version.threadId ? [version.threadId] : [])));
    const owned = yield* findOwnedThreads(threadIds, authorId);
    const threads = new Map(owned.flatMap((thread) => thread ? [[thread.threadId, thread] as const] : []));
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
  })),
});

export const skills = query({
  args: { projectId: v.string() },
  handler: (ctx, args): Promise<Skill[]> => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity) return [];
    const project = yield* findOwnedProject(args.projectId, identity.subject);
    if (!project) return [];
    const driveSkills = (drive: string) => Effect.map(dbRead((db) => db
      .query("driveFiles")
      .withIndex("by_author_drive_path", (q) => q.eq("authorId", identity.subject).eq("drive", drive).gte("path", "skills/").lt("path", "skills0"))
      .collect()), (files) => files.flatMap((file): Skill[] => file.skillName ? [{
      name: file.skillName,
      path: file.path,
      source: "drive",
      ...(file.skillDescription ? { description: file.skillDescription } : {}),
    }] : []));
    return mergeSkills(
      (project.repoSkills ?? []).map((skill) => ({ ...skill, source: "repository" as const })),
      yield* driveSkills(projectDrive(project.projectId)),
      yield* driveSkills(PERSONAL_DRIVE),
    );
  })),
});

export const generateUploadUrl = mutation({
  args: { drive: v.string(), path: v.string(), sizeBytes: v.number() },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* requireDrive(args.drive);
    const path = yield* requireDrivePath(args.path);
    const existing = yield* driveFile(authorId, args.drive, path);
    const usedBytes = yield* driveUsage(authorId);
    if (args.sizeBytes > DRIVE_UPLOAD_LIMIT_BYTES) {
      return yield* new ClientError({ code: "DRIVE_UPLOAD_TOO_LARGE", message: "Each upload can be up to 32 MB." });
    }
    if (usedBytes + args.sizeBytes - (existing?.sizeBytes ?? 0) > DRIVE_QUOTA_BYTES) return yield* fullError(usedBytes);
    return yield* convexPromise(() => r2.generateUploadUrl(driveObjectKey(authorId, crypto.randomUUID())));
  })),
});

export const commitUpload = action({
  args: { drive: v.string(), path: v.string(), key: v.string() },
  handler: (ctx, args): Promise<null> => runDefaultAction(ctx, Effect.gen(function* () {
    const authorId = yield* runQuery(internal.drive.requireDriveInternal, { drive: args.drive });
    const path = yield* requireDrivePath(args.path);
    const upsert = yield* stagedUpsert(authorId, args.drive, path, args.key);
    const result = yield* runMutation(internal.drive.commitInternal, { authorId, upserts: [upsert], deletes: [] });
    if (result.status === "full") {
      yield* discardStaged([args.key]);
      return yield* fullError(result.usedBytes);
    }
    return null;
  })),
});

export const readText = action({
  args: { drive: v.string(), path: v.string() },
  handler: (ctx, args): Promise<{ text: string }> => runDefaultAction(ctx, Effect.gen(function* () {
    const file = yield* runQuery(internal.drive.fileInternal, { drive: args.drive, path: args.path });
    if (file.sizeBytes > DRIVE_TEXT_LIMIT_BYTES) {
      return yield* new ClientError({ code: "DRIVE_FILE_TOO_LARGE", message: "This file is too large to edit here. Download it instead." });
    }
    const binary = () => new ClientError({ code: "DRIVE_FILE_BINARY", message: "This file is not text. Download it instead." });
    const bytes = yield* objectText(file.r2Key).pipe(
      Effect.mapError((error) => isClientFacing(error) ? error : binary()),
    );
    const text = yield* Effect.try({ try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes), catch: binary });
    return { text };
  })),
});

export const saveText = action({
  args: { drive: v.string(), path: v.string(), content: v.string() },
  handler: (ctx, args): Promise<null> => runDefaultAction(ctx, Effect.gen(function* () {
    const authorId = yield* runQuery(internal.drive.requireDriveInternal, { drive: args.drive });
    const path = yield* requireDrivePath(args.path);
    const bytes = new TextEncoder().encode(args.content);
    const key = driveObjectKey(authorId, crypto.randomUUID());
    const contentType = contentTypeFor(path);
    yield* withActionCtx((ctx) => r2.store(r2ActionCtx(ctx), bytes, { key, type: contentType }));
    const result = yield* runMutation(internal.drive.commitInternal, {
      authorId,
      upserts: [{ drive: args.drive, path, r2Key: key, sizeBytes: bytes.byteLength, contentType, ...skillFields(path, args.content) }],
      deletes: [],
    });
    if (result.status === "full") {
      yield* discardStaged([key]);
      return yield* fullError(result.usedBytes);
    }
    return null;
  })),
});

export const downloadUrl = action({
  args: { drive: v.string(), path: v.string() },
  handler: (ctx, args): Promise<string> => runDefaultAction(ctx, Effect.gen(function* () {
    const file = yield* runQuery(internal.drive.fileInternal, { drive: args.drive, path: args.path });
    return yield* signedR2Url(file.r2Key, SIGNED_URL_TTL_SECONDS);
  })),
});

export const remove = mutation({
  args: { drive: v.string(), path: v.string(), folder: v.optional(v.boolean()) },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* requireDrive(args.drive);
    const path = yield* requireDrivePath(args.path);
    const targets = args.folder
      ? yield* dbRead((db) => db
        .query("driveFiles")
        .withIndex("by_author_drive_path", (q) =>
          q.eq("authorId", authorId).eq("drive", args.drive).gte("path", `${path}/`).lt("path", `${path}0`))
        .collect())
      : [yield* driveFile(authorId, args.drive, path)].filter((file): file is Doc<"driveFiles"> => file !== null);
    yield* commitDriveChanges({
      authorId,
      upserts: [],
      deletes: targets.map((file) => ({ drive: file.drive, path: file.path })),
      now: yield* Clock.currentTimeMillis,
    });
    yield* refreshChangedDigests(authorId, targets);
    return targets.length;
  })),
});

export const restore = mutation({
  args: { versionId: v.id("driveVersions") },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const version = yield* dbRead((db) => db.get(args.versionId));
    const now = yield* Clock.currentTimeMillis;
    if (
      !version ||
      version.authorId !== authorId ||
      version.createdAt < now - DRIVE_HISTORY_MS ||
      !(yield* canUseDrive(authorId, version.drive))
    ) {
      return yield* new ClientError({ code: "NOT_FOUND" });
    }
    const current = yield* driveFile(authorId, version.drive, version.path);
    const result = yield* commitDriveChanges({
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
      now: yield* Clock.currentTimeMillis,
    });
    if (result.status === "full") return yield* fullError(result.usedBytes);
    yield* refreshChangedDigests(authorId, [version]);
    if (driveSkillName(version.path)) {
      yield* schedule((ctx): Promise<unknown> => ctx.scheduler.runAfter(0, internal.drive.refreshSkillInternal, {
        authorId,
        drive: version.drive,
        path: version.path,
      }));
    }
    return null;
  })),
});

export const dismissFull = mutation({
  args: { threadId: v.string() },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* findOwnedThread(args.threadId, yield* currentUserId);
    if (thread?.driveFullAt) yield* dbWrite((db) => db.patch(thread._id, { driveFullAt: undefined }));
    return null;
  })),
});

export const refreshSkillInternal = internalAction({
  args: { authorId: v.string(), drive: v.string(), path: v.string() },
  handler: (ctx, args): Promise<null> => runDefaultAction(ctx, Effect.gen(function* () {
    const file = yield* runQuery(internal.drive.fileForAuthorInternal, args);
    if (!file) return null;
    const fields = skillFields(file.path, new TextDecoder().decode(yield* objectText(file.r2Key)));
    yield* runMutation(internal.drive.setSkillFieldsInternal, { fileId: file._id, r2Key: file.r2Key, ...fields });
    return null;
  })),
});

export const refreshPilotDigestInternal = internalAction({
  args: { authorId: v.string(), drive: v.string() },
  handler: (ctx, args): Promise<null> => runDefaultAction(ctx, Effect.gen(function* () {
    const pilotThreadId = drivePilotThreadId(args.drive);
    if (!pilotThreadId) return null;
    const file = yield* runQuery(internal.drive.fileForAuthorInternal, { ...args, path: PILOT_DIGEST_FILE });
    const needsYou = file
      ? digestNeedsYou(new TextDecoder().decode(yield* objectText(file.r2Key)), MAX_COUNTED_NEEDS_YOU).length
      : 0;
    yield* runMutation(internal.pilots.setNeedsYouInternal, {
      authorId: args.authorId,
      pilotThreadId,
      needsYou,
      digestKey: file?.r2Key ?? null,
    });
    return null;
  })),
});

export const fileForAuthorInternal = internalQuery({
  args: { authorId: v.string(), drive: v.string(), path: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, driveFile(args.authorId, args.drive, args.path)),
});

export const setSkillFieldsInternal = internalMutation({
  args: { fileId: v.id("driveFiles"), r2Key: v.string(), skillName: v.optional(v.string()), skillDescription: v.optional(v.string()) },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const file = yield* dbRead((db) => db.get(args.fileId));
    if (file?.r2Key === args.r2Key) {
      yield* dbWrite((db) => db.patch(file._id, { skillName: args.skillName, skillDescription: args.skillDescription }));
    }
    return null;
  })),
});

export const requireDriveInternal = internalQuery({
  args: { drive: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, requireDrive(args.drive)),
});

export const fileInternal = internalQuery({
  args: { drive: v.string(), path: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const authorId = yield* requireDrive(args.drive);
    const file = yield* driveFile(authorId, args.drive, yield* requireDrivePath(args.path));
    if (!file) return yield* new ClientError({ code: "NOT_FOUND" });
    return file;
  })),
});

export const unreferencedKeysInternal = internalQuery({
  args: { keys: v.array(v.string()) },
  handler: (ctx, args): Promise<string[]> => runQueryHandler(ctx, unreferencedKeys(args.keys)),
});

export const commitInternal = internalMutation({
  args: {
    authorId: v.string(),
    threadId: v.optional(v.string()),
    upserts: v.array(upsertValidator),
    deletes: v.array(fileRefValidator),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const drive of new Set(args.upserts.map((file) => file.drive))) {
      if (!(yield* canUseDrive(args.authorId, drive))) return yield* new ClientError({ code: "UNAUTHORIZED" });
    }
    const result = yield* commitDriveChanges({ ...args, now });
    if (result.status === "saved") yield* refreshChangedDigests(args.authorId, [...args.upserts, ...args.deletes]);
    if (args.threadId) {
      const thread = yield* findOwnedThread(args.threadId, args.authorId);
      const driveFullAt = result.status === "full" ? now : undefined;
      if (thread && thread.driveFullAt !== driveFullAt) yield* dbWrite((db) => db.patch(thread._id, { driveFullAt }));
    }
    return result;
  })),
});

export const agentGrantInternal = internalQuery({
  args: { threadId: v.string(), tokenHash: v.string(), assistantMessageId: v.string() },
  handler: (ctx, args): Promise<AgentGrant> => runQueryHandler(ctx, Effect.gen(function* () {
    const { thread } = yield* requireAgentPersistenceGrant(args);
    const pilot = yield* pilotDriveOwner(thread);
    return {
      authorId: thread.authorId,
      projectId: thread.projectId,
      threadId: thread.threadId,
      ...(pilot ? { pilotThreadId: pilot.pilotThreadId, pilotRole: pilot.role } : {}),
    };
  })),
});

export const agentFilesInternal = internalQuery({
  args: { authorId: v.string(), projectId: v.string(), pilotThreadId: v.optional(v.string()) },
  handler: (ctx, args): Promise<{ files: Array<{ scope: DriveScope; path: string; key: string; sizeBytes: number }>; usedBytes: number }> =>
    runQueryHandler(ctx, Effect.gen(function* () {
      const scoped = yield* Effect.forEach(DRIVE_SCOPES, (scope) => {
        const drive = scopeDrive(scope, args);
        if (!drive) return Effect.succeed([]);
        return Effect.flatMap(canUseDrive(args.authorId, drive), (usable) => usable
          ? Effect.map(dbRead((db) => db
            .query("driveFiles")
            .withIndex("by_author_drive_path", (q) => q.eq("authorId", args.authorId).eq("drive", drive))
            .collect()), (files) => files.map((file) => ({ scope, path: file.path, key: file.r2Key, sizeBytes: file.sizeBytes })))
          : Effect.succeed([]));
      }, { concurrency: "unbounded" });
      return { files: scoped.flat(), usedBytes: yield* driveUsage(args.authorId) };
    })),
});

type AgentMountFile = { scope: DriveScope; path: string; key: string; url: string };

export const agentMount = action({
  args: agentGrantArgs,
  handler: (ctx, args): Promise<{
    usedBytes: number;
    quotaBytes: number;
    pilotRole?: PilotRole;
    files: AgentMountFile[];
  }> => runDefaultAction(ctx, Effect.gen(function* () {
    const grant = yield* agentGrant(args);
    const { files, usedBytes } = yield* runQuery(internal.drive.agentFilesInternal, {
      authorId: grant.authorId,
      projectId: grant.projectId,
      pilotThreadId: grant.pilotThreadId,
    });
    return {
      usedBytes,
      quotaBytes: DRIVE_QUOTA_BYTES,
      ...(grant.pilotRole ? { pilotRole: grant.pilotRole } : {}),
      files: yield* Effect.forEach(files, ({ scope, path, key }) =>
        Effect.map(signedR2Url(key, SIGNED_URL_TTL_SECONDS), (url) => ({ scope, path, key, url })), {
        concurrency: "unbounded",
      }),
    };
  })),
});

export const agentPrepareUploads = action({
  args: {
    ...agentGrantArgs,
    files: v.array(v.object({ scope: scopeValidator, path: v.string(), sizeBytes: v.number(), baseKey: v.optional(v.string()) })),
    deletes: v.array(v.object({ scope: scopeValidator, path: v.string(), baseKey: v.string() })),
  },
  handler: (ctx, args): Promise<
    | { status: "full"; usedBytes: number }
    | { status: "ready"; uploads: Array<{ scope: DriveScope; path: string; key: string; url: string }> }
  > => runDefaultAction(ctx, Effect.gen(function* () {
    const grant = yield* agentGrant(args);
    const drive = (scope: DriveScope) => scopeDrive(scope, grant);
    const files = args.files.filter((file) => drive(file.scope) && normalizeDrivePath(file.path) === file.path);
    const plan = yield* runMutation(internal.drive.planAgentChangesInternal, {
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
    if (!plan.fits) return { status: "full" as const, usedBytes: plan.usedBytes };
    return {
      status: "ready" as const,
      uploads: yield* Effect.forEach(files, ({ scope, path }) =>
        Effect.map(
          convexPromise(() => r2.generateUploadUrl(driveObjectKey(grant.authorId, crypto.randomUUID()))),
          (upload) => ({ scope, path, ...upload }),
        ), { concurrency: "unbounded" }),
    };
  })),
});

export const planAgentChangesInternal = internalMutation({
  args: {
    authorId: v.string(),
    threadId: v.string(),
    upserts: v.array(v.object({ drive: v.string(), path: v.string(), sizeBytes: v.number(), baseKey: v.union(v.string(), v.null()) })),
    deletes: v.array(fileRefValidator),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const plan = yield* planDriveChanges(args.authorId, args.upserts, args.deletes);
    if (!plan.fits) {
      const thread = yield* findOwnedThread(args.threadId, args.authorId);
      const now = yield* Clock.currentTimeMillis;
      if (thread) yield* dbWrite((db) => db.patch(thread._id, { driveFullAt: now }));
    }
    return { fits: plan.fits, usedBytes: plan.usedBytes };
  })),
});

export const agentCommit = action({
  args: {
    ...agentGrantArgs,
    upserts: v.array(v.object({ scope: scopeValidator, path: v.string(), key: v.string(), baseKey: v.optional(v.string()) })),
    deletes: v.array(v.object({ scope: scopeValidator, path: v.string(), baseKey: v.string() })),
  },
  handler: (ctx, args): Promise<{
    status: "saved" | "full";
    usedBytes: number;
    conflicts: string[];
    unstagedKeys: string[];
    deletesApplied: boolean;
  }> => runDefaultAction(ctx, Effect.gen(function* () {
    const grant = yield* agentGrant(args);
    const drive = (scope: DriveScope) => scopeDrive(scope, grant);
    const requireScopeDrive = (scope: DriveScope) => {
      const target = drive(scope);
      return target ? Effect.succeed(target) : Effect.fail(new ClientError({ code: "UNAUTHORIZED" }));
    };
    const ownKeys = args.upserts.map((file) => file.key).filter((key) => isDriveObjectKeyFor(grant.authorId, key));
    const committed = yield* Effect.exit(Effect.gen(function* () {
      const staged = yield* Effect.forEach(args.upserts, (file) => Effect.exit(Effect.gen(function* () {
        const target = yield* requireScopeDrive(file.scope);
        const path = yield* requireDrivePath(file.path);
        return { ...yield* stagedUpsert(grant.authorId, target, path, file.key), baseKey: file.baseKey ?? null };
      })), { concurrency: "unbounded" });
      const deletesApplied = staged.every(Exit.isSuccess);
      const result = yield* runMutation(internal.drive.commitInternal, {
        authorId: grant.authorId,
        threadId: grant.threadId,
        upserts: staged.flatMap((exit) => Exit.isSuccess(exit) ? [exit.value] : []),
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
        unstagedKeys: args.upserts.flatMap((file, index) => staged[index] && Exit.isSuccess(staged[index]) ? [] : [file.key]),
        deletesApplied: result.status === "saved" && deletesApplied,
      };
    }));
    yield* discardStaged(ownKeys);
    return yield* committed;
  })),
});

export const agentRecordSkills = action({
  args: { ...agentGrantArgs, skills: v.array(repoSkillValidator) },
  handler: (ctx, args): Promise<null> => runDefaultAction(ctx, Effect.gen(function* () {
    const grant = yield* agentGrant(args);
    yield* runMutation(internal.drive.recordRepoSkillsInternal, {
      authorId: grant.authorId,
      projectId: grant.projectId,
      threadId: grant.threadId,
      skills: args.skills,
    });
    return null;
  })),
});

export const recordRepoSkillsInternal = internalMutation({
  args: { authorId: v.string(), projectId: v.string(), threadId: v.string(), skills: v.array(repoSkillValidator) },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const project = yield* findOwnedProject(args.projectId, args.authorId);
    if (!project || JSON.stringify(project.repoSkills ?? []) === JSON.stringify(args.skills)) return null;
    yield* dbWrite((db) => db.patch(project._id, { repoSkills: args.skills }));
    return null;
  })),
});

export const purgeExpiredVersionsInternal = internalMutation({
  args: {},
  handler: (ctx) => runMutationHandler(ctx, Effect.gen(function* () {
    const before = (yield* Clock.currentTimeMillis) - DRIVE_HISTORY_MS;
    const expired = yield* dbRead((db) => db
      .query("driveVersions")
      .withIndex("by_created", (q) => q.lt("createdAt", before))
      .take(200));
    yield* Effect.forEach(expired, (version) => dbWrite((db) => db.delete(version._id)), { concurrency: "unbounded", discard: true });
    const keys = Array.from(new Set(expired.map((version) => version.r2Key)));
    yield* deleteR2Objects(yield* unreferencedKeys(keys));
    if (expired.length === 200) {
      yield* schedule((ctx): Promise<unknown> => ctx.scheduler.runAfter(0, internal.drive.purgeExpiredVersionsInternal, {}));
    }
    return null;
  })),
});
