import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { PROVIDER_LOGOS, type ProviderLogoShape } from "@autopr/shared/provider-logos";

const LOGOS: Record<AgentProvider, ProviderLogoShape> = PROVIDER_LOGOS;

export function ProviderLogo({ provider, className }: { provider: AgentProvider; className?: string }) {
  const { viewBox, evenOdd, paths } = LOGOS[provider];
  return (
    <svg className={className} fill="currentColor" fillRule={evenOdd ? "evenodd" : undefined} viewBox={viewBox} aria-hidden>
      {paths.map(({ d, opacity }) => <path key={d} d={d} opacity={opacity} />)}
    </svg>
  );
}
