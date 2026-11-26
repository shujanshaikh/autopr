import { sandboxProviders } from "@autopr/config/sandbox-providers";
import { v } from "convex/values";

export {
  isNativeSandboxProvider,
  resolvedSandboxProvider,
  sandboxProviderLabel,
  sandboxProviders,
  type SandboxProvider,
  type SdkSandboxProvider,
} from "@autopr/config/sandbox-providers";

export const sandboxProviderValidator = v.union(...sandboxProviders.map((provider) => v.literal(provider)));
