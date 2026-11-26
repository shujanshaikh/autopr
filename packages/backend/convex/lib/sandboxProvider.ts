import { sandboxProviders } from "@autopr/config/sandbox-providers";
import { type Infer, v } from "convex/values";

// Apps still import these through the backend; new code should use @autopr/config directly.
export {
  isNativeSandboxProvider,
  resolvedSandboxProvider,
  sandboxProviderLabel,
  sandboxProviders,
  type SandboxProvider,
  type SdkSandboxProvider,
} from "@autopr/config/sandbox-providers";

export const sandboxProviderValidator = v.union(...sandboxProviders.map((provider) => v.literal(provider)));

export const sandboxStatusValidator = v.union(v.literal("creating"), v.literal("ready"), v.literal("failed"));

export const sandboxRuntimeStatusValidator = v.union(
  v.literal("started"),
  v.literal("stopped"),
  v.literal("archived"),
  v.literal("unknown"),
);

export type SandboxRuntimeStatus = Infer<typeof sandboxRuntimeStatusValidator>;

export const sandboxSecretValidator = v.object({
  envName: v.string(),
  secretId: v.string(),
  secretName: v.string(),
  hosts: v.array(v.string()),
  updatedAt: v.number(),
});

export const sandboxEnvironmentVariableValidator = v.object({
  envName: v.string(),
  updatedAt: v.number(),
});
