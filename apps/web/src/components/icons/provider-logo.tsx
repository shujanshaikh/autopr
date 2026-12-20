import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";

import { AnthropicLogo } from "#/components/icons/anthropic-logo";
import { GoogleLogo } from "#/components/icons/google-logo";
import { OpenAILogo } from "#/components/icons/openai-logo";

const LOGOS = { anthropic: AnthropicLogo, openai: OpenAILogo, google: GoogleLogo } satisfies Record<AgentProvider, unknown>;

export function ProviderLogo({ provider, className }: { provider: AgentProvider; className?: string }) {
  const Logo = LOGOS[provider];
  return <Logo className={className} />;
}
