import { ChevronDown, type LucideIcon } from "lucide-react-native";
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import { useAppTheme } from "../hooks/useAppTheme";
import type { AppTheme } from "../theme";

const TOOLBAR_CONTROL_HEIGHT = 44;

export function ComposerToolbarRow({ children }: { children: ReactNode }) {
  return <View style={styles.row}>{children}</View>;
}

export function ComposerToolbarScroller({ children }: { children: ReactNode }) {
  return (
    <ScrollView
      contentContainerStyle={styles.scrollerContent}
      horizontal
      keyboardShouldPersistTaps="always"
      showsHorizontalScrollIndicator={false}
      style={styles.scroller}
    >
      {children}
    </ScrollView>
  );
}

type ToolbarVariant = "default" | "primary" | "danger";

function toolbarColors(variant: ToolbarVariant, theme: AppTheme) {
  if (variant === "primary") return { background: theme.accent, foreground: theme.accentInk };
  if (variant === "danger") return { background: theme.dangerSoft, foreground: theme.danger };
  return { background: theme.surfaceSoft, foreground: theme.ink };
}

function toolbarOpacity(disabled: boolean, pressed: boolean) {
  if (disabled) return 0.42;
  return pressed ? 0.72 : 1;
}

function toolbarLeading(
  loading: boolean,
  iconNode: ReactNode,
  Icon: LucideIcon | undefined,
  foreground: string,
) {
  if (loading) return <ActivityIndicator color={foreground} size="small" />;
  if (iconNode) return <View style={styles.buttonIcon}>{iconNode}</View>;
  if (Icon) return <Icon color={foreground} size={17} strokeWidth={2.1} />;
  return null;
}

export function ComposerToolbarButton({
  icon: Icon,
  iconNode,
  label,
  accessibilityLabel,
  chevron = false,
  variant = "default",
  disabled = false,
  loading = false,
  onPress,
}: {
  icon?: LucideIcon;
  iconNode?: ReactNode;
  label?: string;
  accessibilityLabel?: string;
  chevron?: boolean;
  variant?: ToolbarVariant;
  disabled?: boolean;
  loading?: boolean;
  onPress: () => void;
}) {
  const theme = useAppTheme();
  const isCircle = !label;
  const { background, foreground } = toolbarColors(variant, theme);
  const inactive = disabled || loading;

  return (
    <Pressable
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityRole="button"
      accessibilityState={{ disabled: inactive }}
      disabled={inactive}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        isCircle ? styles.buttonCircle : styles.buttonPill,
        {
          backgroundColor: background,
          borderColor: theme.mode === "dark" ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.06)",
          opacity: toolbarOpacity(disabled, pressed),
        },
      ]}
    >
      {toolbarLeading(loading, iconNode, Icon, foreground)}
      {label ? (
        <Text numberOfLines={1} style={[styles.buttonLabel, { color: foreground }]}>
          {label}
        </Text>
      ) : null}
      {chevron ? <ChevronDown color={theme.faint} size={12} strokeWidth={2.4} /> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 7, paddingTop: 8 },
  scroller: { flex: 1, minWidth: 0 },
  scrollerContent: { alignItems: "center", gap: 7, paddingRight: 2 },
  button: {
    height: TOOLBAR_CONTROL_HEIGHT,
    maxWidth: 190,
    borderRadius: TOOLBAR_CONTROL_HEIGHT / 2,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
  },
  buttonCircle: { width: TOOLBAR_CONTROL_HEIGHT },
  buttonPill: { paddingHorizontal: 14, gap: 7 },
  buttonIcon: { width: 17, height: 17, alignItems: "center", justifyContent: "center" },
  buttonLabel: { flexShrink: 1, fontFamily: "DMSans_700Bold", fontSize: 14, letterSpacing: -0.2 },
});
