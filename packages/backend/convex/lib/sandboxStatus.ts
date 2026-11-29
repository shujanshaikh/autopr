import { type Infer, v } from "convex/values";

export const sandboxStatusValidator = v.union(v.literal("creating"), v.literal("ready"), v.literal("failed"));

export const sandboxRuntimeStatusValidator = v.union(
  v.literal("started"),
  v.literal("stopped"),
  v.literal("unknown"),
);

export type SandboxRuntimeStatus = Infer<typeof sandboxRuntimeStatusValidator>;

export const sandboxEnvironmentVariableValidator = v.object({
  envName: v.string(),
  updatedAt: v.number(),
});
