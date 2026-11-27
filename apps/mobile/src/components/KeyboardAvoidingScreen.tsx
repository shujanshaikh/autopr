import { useCallback, useRef, useState, type ReactNode } from "react";
import {
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";

export function KeyboardAvoidingScreen({
  children,
  style,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const wrapperRef = useRef<View>(null);
  const [offset, setOffset] = useState(0);

  const onLayout = useCallback((_event: LayoutChangeEvent) => {
    if (Platform.OS !== "ios") return;
    wrapperRef.current?.measureInWindow((_x, windowY) => {
      const next = Math.max(0, Math.round(windowY));
      setOffset((current) => (Math.abs(current - next) < 1 ? current : next));
    });
  }, []);

  return (
    <View onLayout={onLayout} ref={wrapperRef} style={style}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        keyboardVerticalOffset={offset}
        style={styles.fill}
      >
        {children}
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
});
