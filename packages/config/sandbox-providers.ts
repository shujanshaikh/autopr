/**
 * Sandbox providers Autopr can run projects on. Daytona and E2B have native
 * integrations with the desktop, previews, recordings, cost tracking, and project
 * env vars. The others run commands, files, and git through the Sandbox SDK
 * (https://github.com/opencoredev/sandbox-sdk) and read `<NAME>_API_KEY`.
 */
export const sandboxProviders = [
  "daytona",
  "e2b",
  "boat",
  "freestyle",
  "instabox",
  "maritime",
  "sandboxer",
  "styne",
  "superserve",
] as const;

export type SandboxProvider = (typeof sandboxProviders)[number];
export type NativeSandboxProvider = "daytona" | "e2b";
export type SdkSandboxProvider = Exclude<SandboxProvider, NativeSandboxProvider>;

const labels: Record<SandboxProvider, string> = {
  daytona: "Daytona",
  e2b: "E2B",
  boat: "Boat",
  freestyle: "Freestyle",
  instabox: "Instabox",
  maritime: "Maritime",
  sandboxer: "Sandboxer",
  styne: "Styne",
  superserve: "Superserve",
};

/** Projects created before provider selection shipped are Daytona projects. */
export function resolvedSandboxProvider(provider?: SandboxProvider): SandboxProvider {
  return provider ?? "daytona";
}

export function sandboxProviderLabel(provider?: SandboxProvider): string {
  return labels[resolvedSandboxProvider(provider)];
}

/** Desktop, previews, recordings, cost tracking, and project env vars exist only on these. */
export function isNativeSandboxProvider(provider?: SandboxProvider): provider is NativeSandboxProvider | undefined {
  const resolved = resolvedSandboxProvider(provider);
  return resolved === "daytona" || resolved === "e2b";
}

/**
 * Whether Stop keeps the sandbox's disk. Boat cannot pause, so Stop deletes its
 * sandbox and Start creates a new one and clones the repository again.
 */
export function sandboxProviderKeepsDiskWhenStopped(provider?: SandboxProvider): boolean {
  return resolvedSandboxProvider(provider) !== "boat";
}
