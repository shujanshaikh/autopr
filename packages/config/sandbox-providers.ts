export const sandboxProviders = [
  "daytona",
  "e2b",
  "boat",
  "freestyle",
  "instabox",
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
};

export function resolvedSandboxProvider(provider?: SandboxProvider): SandboxProvider {
  return provider ?? "daytona";
}

export function sandboxProviderLabel(provider?: SandboxProvider): string {
  return labels[resolvedSandboxProvider(provider)];
}

export function isNativeSandboxProvider(provider?: SandboxProvider): provider is NativeSandboxProvider | undefined {
  const resolved = resolvedSandboxProvider(provider);
  return resolved === "daytona" || resolved === "e2b";
}
