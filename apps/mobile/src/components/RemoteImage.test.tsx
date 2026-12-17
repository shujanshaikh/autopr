import type { ImageProps } from "expo-image";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const renderedImages: ImageProps[] = [];

vi.mock("expo-image", () => ({
  Image: (props: ImageProps) => {
    renderedImages.push(props);
    return createElement("img", { alt: props.accessibilityLabel });
  },
}));

vi.mock("lucide-react-native", () => ({
  Image: () => createElement("span"),
}));

vi.mock("react-native", () => ({
  Pressable: ({ children }: { children?: unknown }) => createElement("button", null, children as never),
  StyleSheet: {
    create: <T extends Record<string, unknown>>(styles: T) => styles,
    hairlineWidth: 1,
  },
  Text: ({ children }: { children?: unknown }) => createElement("span", null, children as never),
}));

vi.mock("../hooks/useAppTheme", () => ({
  useAppTheme: () => ({
    line: "#cccccc",
    muted: "#666666",
  }),
}));

vi.mock("../config", () => ({
  mobileConfig: {
    convexUrl: "",
    webUrl: "",
    attachmentOrigin: "https://assets.example.com",
    trustedFileHosts: [],
  },
}));

const { RemoteImage } = await import("./RemoteImage");

describe("RemoteImage", () => {
  beforeEach(() => {
    renderedImages.length = 0;
  });

  it("passes uri and cacheKey to expo-image for first-party R2 images", () => {
    const url = "https://bucket.account.r2.cloudflarestorage.com/uploads/u1/photo.jpg?X-Amz-Signature=sig-0";
    renderToStaticMarkup(
      createElement(RemoteImage, {
        url,
        cacheKey: "uploads/u1/photo.jpg",
        accessibilityLabel: "photo.jpg",
      }),
    );

    expect(renderedImages).toHaveLength(1);
    expect(renderedImages[0]?.source).toEqual({
      uri: url,
      cacheKey: "uploads/u1/photo.jpg",
    });
    expect(typeof renderedImages[0]?.onError).toBe("function");
  });

  it("omits cacheKey when not provided", () => {
    const url = "https://assets.example.com/photo.png";
    renderToStaticMarkup(
      createElement(RemoteImage, {
        url,
        accessibilityLabel: "photo.png",
      }),
    );

    expect(renderedImages).toHaveLength(1);
    expect(renderedImages[0]?.source).toEqual({ uri: url });
  });

  it("keeps third-party images gated until requested", () => {
    const markup = renderToStaticMarkup(
      createElement(RemoteImage, {
        url: "https://tracker.example.com/pixel.png",
        accessibilityLabel: "pixel.png",
      }),
    );

    expect(renderedImages).toHaveLength(0);
    expect(markup).toContain("Tap to load image from tracker.example.com");
  });
});
