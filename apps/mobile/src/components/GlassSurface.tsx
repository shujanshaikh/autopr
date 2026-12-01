import { requireOptionalNativeModule } from "expo";
import { GlassView, isGlassEffectAPIAvailable } from "expo-glass-effect";
import type { PropsWithChildren } from "react";
import { Platform, View, type ViewProps, type ViewStyle } from "react-native";

import { useAppTheme } from "../hooks/useAppTheme";

const hasNativeGlassModule =
  Platform.OS === "ios" && requireOptionalNativeModule("ExpoGlassEffect") !== null;

function nativeTint(translucent: boolean, dark: boolean) {
  if (translucent) return dark ? "#1E1E2033" : "#FAFAFC38";
  return dark ? "#181818B8" : "#FFFFFFA8";
}

function fallbackBackground(translucent: boolean, dark: boolean) {
  if (translucent) return dark ? "rgba(30,30,32,0.88)" : "rgba(250,250,252,0.9)";
  return dark ? "rgba(24,24,24,0.94)" : "rgba(255,255,255,0.94)";
}

type Props = PropsWithChildren<ViewProps & {
  radius?: number;
  interactive?: boolean;
  translucent?: boolean;
}>;

export function GlassSurface({
  children,
  radius = 24,
  interactive = false,
  translucent = false,
  style,
  ...props
}: Props) {
  const theme = useAppTheme();
  const supportsNativeGlass = hasNativeGlassModule && isGlassEffectAPIAvailable();
  const dark = theme.mode === "dark";
  const chrome: ViewStyle = {
    borderRadius: radius,
    overflow: "hidden",
    borderWidth: 1,
    borderColor: dark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.07)",
  };

  if (supportsNativeGlass) {
    return (
      <GlassView
        {...props}
        glassEffectStyle="regular"
        isInteractive={interactive}
        tintColor={nativeTint(translucent, dark)}
        colorScheme={theme.mode}
        style={[chrome, style]}
      >
        {children}
      </GlassView>
    );
  }

  return (
    <View {...props} style={[chrome, { backgroundColor: fallbackBackground(translucent, dark) }, style]}>
      {children}
    </View>
  );
}
