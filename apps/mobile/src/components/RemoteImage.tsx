import { Image, type ImageStyle } from "expo-image";
import { Image as ImageIcon } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, type StyleProp } from "react-native";

import { useAppTheme } from "../hooks/useAppTheme";
import {
  failRemoteImageState,
  initialRemoteImageState,
  remoteImageIdentity,
  remoteImageSource,
  resolveRemoteImageState,
  type RemoteImageState,
} from "../lib/remoteImage";
import { imageHostLabel, isFirstPartyImageUrl } from "../lib/urls";

type RemoteImageProps = {
  url: string;
  cacheKey?: string;
  accessibilityLabel: string;
  style?: StyleProp<ImageStyle>;
};

export function RemoteImage({ url, cacheKey, accessibilityLabel, style }: RemoteImageProps) {
  const theme = useAppTheme();
  const [imageState, setImageState] = useState<RemoteImageState>(() =>
    initialRemoteImageState(url, cacheKey),
  );
  const nextImageState = resolveRemoteImageState(imageState, url, cacheKey);
  if (nextImageState !== imageState) {
    setImageState(nextImageState);
  }
  const activeUrl = nextImageState.activeUrl;
  const identity = remoteImageIdentity(activeUrl, cacheKey);
  const [loadedIdentity, setLoadedIdentity] = useState<string | null>(null);
  const loadRequested = loadedIdentity === identity;
  const latestUrlRef = useRef(url);
  useEffect(() => {
    latestUrlRef.current = url;
  }, [url]);
  const source = useMemo(() => remoteImageSource(activeUrl, cacheKey), [activeUrl, cacheKey]);
  const handleError = useCallback(() => {
    setImageState((current) => failRemoteImageState(current, latestUrlRef.current, cacheKey));
  }, [cacheKey]);

  if (loadRequested || isFirstPartyImageUrl(activeUrl)) {
    return (
      <Image
        accessibilityLabel={accessibilityLabel}
        onError={handleError}
        source={source}
        style={style}
      />
    );
  }

  const host = imageHostLabel(activeUrl);
  const label = host ? `Tap to load image from ${host}` : "Tap to load image";
  return (
    <Pressable
      accessibilityLabel={`${accessibilityLabel}. ${label}`}
      accessibilityRole="button"
      onPress={() => setLoadedIdentity(identity)}
      style={[style, styles.gated, { borderColor: theme.line }]}
    >
      <ImageIcon color={theme.muted} size={18} />
      <Text numberOfLines={2} style={[styles.gatedLabel, { color: theme.muted }]}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  gated: {
    alignItems: "center",
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
    justifyContent: "center",
    padding: 14,
  },
  gatedLabel: {
    fontFamily: "DMSans_500Medium",
    fontSize: 11,
    textAlign: "center",
  },
});
