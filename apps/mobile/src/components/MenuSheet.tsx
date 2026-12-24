import { Check, ChevronDown } from "lucide-react-native";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { FlatList, Keyboard, Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import { useAppTheme } from "../hooks/useAppTheme";
import { GlassSurface } from "./GlassSurface";

export type MenuAnchor = { x: number; y: number; width: number; height: number };

export type MenuOption = {
  id: string;
  label: string;
  selected: boolean;
};

type Frame = { x: number; y: number; width: number; height: number };

const MENU_WIDTH = 250;
const MENU_RADIUS = 14;
const SCREEN_MARGIN = 12;
const ANCHOR_GAP = 6;
const MAX_MENU_HEIGHT = 480;
const MIN_DOWNWARD_SPACE = 280;
const SEARCH_ABOVE = 20;

function useKeyboardHeight() {
  const [height, setHeight] = useState(0);

  useEffect(() => {
    const shown = Keyboard.addListener("keyboardDidShow", (event) => {
      setHeight(event.endCoordinates.height);
    });
    const hidden = Keyboard.addListener("keyboardDidHide", () => setHeight(0));
    return () => {
      shown.remove();
      hidden.remove();
    };
  }, []);

  return height;
}

const MenuRow = memo(function MenuRow({
  option,
  onSelect,
}: {
  option: MenuOption;
  onSelect: (id: string) => void;
}) {
  const theme = useAppTheme();
  const select = useCallback(() => onSelect(option.id), [onSelect, option.id]);

  return (
    <Pressable
      accessibilityLabel={option.label}
      accessibilityRole="radio"
      accessibilityState={{ checked: option.selected }}
      onPress={select}
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: pressed ? theme.surfaceSoft : "transparent" },
      ]}
    >
      <View style={styles.rowCheck}>
        {option.selected ? <Check color={theme.ink} size={16} strokeWidth={2.6} /> : null}
      </View>
      <Text numberOfLines={1} style={[styles.rowLabel, { color: theme.ink }]}>
        {option.label}
      </Text>
    </Pressable>
  );
});

function menuPlacement(anchor: MenuAnchor, overlay: Frame, keyboardHeight: number) {
  const local = { x: anchor.x - overlay.x, y: anchor.y - overlay.y, width: anchor.width, height: anchor.height };
  const preferredLeft = local.x + local.width / 2 <= overlay.width / 2
    ? local.x
    : local.x + local.width - MENU_WIDTH;
  const left = Math.min(
    Math.max(preferredLeft, SCREEN_MARGIN),
    Math.max(overlay.width - MENU_WIDTH - SCREEN_MARGIN, SCREEN_MARGIN),
  );
  const usableBottom = overlay.height - keyboardHeight;
  const spaceBelow = usableBottom - (local.y + local.height) - ANCHOR_GAP - SCREEN_MARGIN;
  const spaceAbove = local.y - ANCHOR_GAP - SCREEN_MARGIN;
  const opensDown = spaceBelow >= MIN_DOWNWARD_SPACE || spaceBelow >= spaceAbove;
  const maxHeight = Math.min(opensDown ? spaceBelow : spaceAbove, MAX_MENU_HEIGHT);

  return {
    left,
    maxHeight,
    ...(opensDown
      ? { top: local.y + local.height + ANCHOR_GAP }
      : { bottom: overlay.height - local.y + ANCHOR_GAP }),
  };
}

export function MenuSheet({
  visible,
  title,
  options,
  anchor,
  onSelect,
  onClose,
}: {
  visible: boolean;
  title: string;
  options: readonly MenuOption[];
  anchor?: MenuAnchor | null;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const theme = useAppTheme();
  const keyboardHeight = useKeyboardHeight();
  const overlayRef = useRef<View>(null);
  const [overlay, setOverlay] = useState<Frame | null>(null);
  const [search, setSearch] = useState("");

  const measureOverlay = useCallback(() => {
    overlayRef.current?.measureInWindow((x, y, width, height) => {
      setOverlay({ x, y, width, height });
    });
  }, []);

  const select = useCallback((id: string) => {
    onSelect(id);
    onClose();
  }, [onClose, onSelect]);

  const renderOption = useCallback(
    ({ item }: { item: MenuOption }) => <MenuRow onSelect={select} option={item} />,
    [select],
  );

  if (!visible) {
    if (search) setSearch("");
    return null;
  }

  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const found = words.length === 0 ? options : options.filter((option) => {
    const label = option.label.toLowerCase();
    return words.every((word) => label.includes(word));
  });
  const placement = anchor && overlay ? menuPlacement(anchor, overlay, keyboardHeight) : null;

  return (
    <View
      onLayout={measureOverlay}
      ref={overlayRef}
      style={styles.overlay}
    >
      <Pressable
        accessibilityLabel={`Close ${title.toLowerCase()} menu`}
        onPress={onClose}
        style={styles.backdrop}
      />
      {placement ? (
        <View style={[styles.card, placement]}>
          <GlassSurface accessibilityRole="radiogroup" radius={MENU_RADIUS} style={styles.surface}>
            <Pressable
              accessibilityHint="Closes this menu"
              accessibilityRole="button"
              onPress={onClose}
              style={styles.header}
            >
              <Text numberOfLines={1} style={[styles.title, { color: theme.ink }]}>{title}</Text>
              <ChevronDown color={theme.muted} size={16} strokeWidth={2.4} />
            </Pressable>
            <View style={[styles.divider, { backgroundColor: theme.line }]} />
            {options.length > SEARCH_ABOVE ? (
              <TextInput
                accessibilityLabel={`Search ${title.toLowerCase()}`}
                autoCapitalize="none"
                autoCorrect={false}
                onChangeText={setSearch}
                placeholder="Search"
                placeholderTextColor={theme.muted}
                style={[styles.search, { color: theme.ink, backgroundColor: theme.surfaceSoft }]}
                value={search}
              />
            ) : null}
            <FlatList
              bounces={false}
              contentContainerStyle={styles.list}
              data={found}
              keyboardShouldPersistTaps="always"
              keyExtractor={(option) => option.id}
              renderItem={renderOption}
              showsVerticalScrollIndicator={false}
            />
          </GlassSurface>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: { position: "absolute", inset: 0 },
  backdrop: { position: "absolute", inset: 0 },
  card: {
    position: "absolute",
    width: MENU_WIDTH,
    borderRadius: MENU_RADIUS,
    boxShadow: "0 14px 32px rgba(0,0,0,0.3)",
  },
  surface: { flexShrink: 1, paddingBottom: 5 },
  header: {
    minHeight: 42,
    paddingHorizontal: 14,
    paddingTop: 2,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  title: { flexShrink: 1, fontFamily: "DMSans_700Bold", fontSize: 16, letterSpacing: -0.3 },
  divider: { height: StyleSheet.hairlineWidth, marginHorizontal: 14, marginBottom: 3 },
  search: {
    height: 36,
    marginHorizontal: 10,
    marginVertical: 5,
    paddingHorizontal: 10,
    paddingVertical: 0,
    borderRadius: 9,
    fontFamily: "DMSans_400Regular",
    fontSize: 15,
  },
  list: { paddingVertical: 2 },
  row: {
    minHeight: 42,
    paddingRight: 14,
    paddingVertical: 7,
    flexDirection: "row",
    alignItems: "center",
  },
  rowCheck: { width: 36, alignItems: "center", justifyContent: "center" },
  rowLabel: { flexShrink: 1, fontFamily: "DMSans_400Regular", fontSize: 16, letterSpacing: -0.2 },
});
