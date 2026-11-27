import type { Auth } from "convex/server";
import { ConvexError } from "convex/values";

import type { QueryCtx } from "../_generated/server";

type DbCtx = { db: QueryCtx["db"] };
type OwnerCtx = DbCtx & { auth: Auth };

export async function requireUserId(ctx: { auth: Auth }) {
  const identity = await ctx.auth.getUserIdentity();

  if (!identity) {
    throw new ConvexError({ code: "UNAUTHORIZED" });
  }

  return identity.subject;
}

export async function identityOrganizationId(ctx: { auth: Auth }) {
  const organizationId = (await ctx.auth.getUserIdentity())?.org_id;
  return typeof organizationId === "string" ? organizationId : undefined;
}

export async function findOwnedThread(ctx: DbCtx, threadId: string, authorId: string) {
  const thread = await ctx.db
    .query("threads")
    .withIndex("by_thread_id", (q) => q.eq("threadId", threadId))
    .unique();
  return thread?.authorId === authorId ? thread : null;
}

export async function findOwnedProject(ctx: DbCtx, projectId: string, authorId: string) {
  const project = await ctx.db
    .query("projects")
    .withIndex("by_project_id", (q) => q.eq("projectId", projectId))
    .unique();
  return project?.authorId === authorId ? project : null;
}

export async function requireOwnedThread(ctx: OwnerCtx, threadId: string, authorId?: string) {
  const thread = await findOwnedThread(ctx, threadId, authorId ?? await requireUserId(ctx));
  if (!thread) throw new ConvexError({ code: "UNAUTHORIZED" });
  return thread;
}

export async function requireOwnedProject(ctx: OwnerCtx, projectId: string, authorId?: string) {
  const project = await findOwnedProject(ctx, projectId, authorId ?? await requireUserId(ctx));
  if (!project) throw new ConvexError({ code: "UNAUTHORIZED" });
  return project;
}

