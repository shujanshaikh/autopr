import type { Auth } from "convex/server";
import { ConvexError } from "convex/values";

export const AUTOPR_SERVER_ISSUER = "https://autopr.invalid";
export const AUTOPR_SERVER_AUDIENCE = "autopr-server";
export const AUTOPR_SERVER_SUBJECT = "autopr:server";

export async function requireServer(ctx: { auth: Auth }) {
  const identity = await ctx.auth.getUserIdentity();
  if (identity?.issuer !== AUTOPR_SERVER_ISSUER || identity.subject !== AUTOPR_SERVER_SUBJECT) {
    throw new ConvexError({ code: "UNAUTHORIZED" });
  }
}
