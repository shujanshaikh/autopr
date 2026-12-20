import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";

import { AnthropicIcon } from "./AnthropicIcon";
import { GoogleIcon } from "./GoogleIcon";
import { OpenAIIcon } from "./OpenAIIcon";

const ICONS = { anthropic: AnthropicIcon, openai: OpenAIIcon, google: GoogleIcon } satisfies Record<AgentProvider, unknown>;

export function ProviderIcon({ provider = "openai", size }: { provider?: AgentProvider; size: number }) {
  const Icon = ICONS[provider];
  return <Icon size={size} />;
}
