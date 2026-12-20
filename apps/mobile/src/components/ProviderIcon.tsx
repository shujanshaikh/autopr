import { PROVIDER_LABELS } from "@autopr/backend/convex/lib/agentModels";
import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { PROVIDER_LOGOS, type ProviderLogoShape } from "@autopr/shared/provider-logos";
import { Path, Svg } from "react-native-svg";

import { useAppTheme } from "../hooks/useAppTheme";

const LOGOS: Record<AgentProvider, ProviderLogoShape> = PROVIDER_LOGOS;

export function ProviderIcon({ provider = "openai", size }: { provider?: AgentProvider; size: number }) {
  const theme = useAppTheme();
  const { viewBox, evenOdd, paths } = LOGOS[provider];
  return (
    <Svg accessibilityLabel={PROVIDER_LABELS[provider]} width={size} height={size} viewBox={viewBox} fill="none">
      {paths.map(({ d, opacity }) => <Path key={d} d={d} fill={theme.ink} fillRule={evenOdd ? "evenodd" : "nonzero"} opacity={opacity} />)}
    </Svg>
  );
}
