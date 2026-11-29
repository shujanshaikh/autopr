import { v } from "convex/values";

export const driveVersionActionValidator = v.union(
  v.literal("created"),
  v.literal("updated"),
  v.literal("deleted"),
  v.literal("restored"),
  v.literal("replaced"),
);

export const repoSkillValidator = v.object({
  name: v.string(),
  description: v.optional(v.string()),
  path: v.string(),
});
