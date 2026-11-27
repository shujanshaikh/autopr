# ADR 0007: Mobile and Web UI Architecture and Security Gates

**Status:** Accepted

## Context

Web (TanStack Start + React) and mobile (Expo / React Native) render untrusted agent-influenceable markdown, images, diffs, and live streaming responses while managing native keyboards, keychains, and long-lived background mutations.

## Decisions

### 1. Mobile session, networking, and security gates (`apps/mobile`)
- **Generation-fenced auth & serialized keychain writes:** `Session.ts` increments a monotonic `generation` counter on every sign-in/sign-out and gates all state updates and keychain writes on matching the current generation. Keychain persistence is serialized behind a 1-permit semaphore and marked `Effect.uninterruptible` because native iOS Keychain / Android Keystore writes cannot be cancelled. Keychain write failures during token refresh degrade to warnings because the refreshed session is already live in memory. Concurrent refreshes share one service-scoped `Deferred` so one caller's unmount cannot abort a rotating refresh for others.
- **Pinned `expo/fetch`:** `FetchHttpClient.layer` explicitly injects `expo/fetch` so SSE streaming still works even if `EXPO_PUBLIC_USE_RN_FETCH` reverts global `fetch` to React Native's buffering implementation (`apps/mobile/src/runtime.tsx`).
- **Agent-influenceable URL & image privacy gates:**
  - `externalUrlForOpen` is the single gate before `Linking.openURL`, allowing only `https:` and `mailto:` (`apps/mobile/src/lib/urls.ts`). `RichMessageText` defaults to `confirmOpenExternalUrl` (showing the raw URL in an `Alert` to expose lookalike hosts), requiring user-authored bubbles to opt into direct `openExternalUrl` (`ThreadMessage.tsx`, `openUrl.ts`).
  - `RemoteImage` auto-loads only first-party origins (configured attachment origin, web app, Convex `.convex.cloud`/`.convex.site`, `.r2.cloudflarestorage.com`, `EXPO_PUBLIC_TRUSTED_FILE_HOSTS`, and `data:image/`), using leading-dot suffix matching to block lookalike hosts like `evilr2.cloudflarestorage.com`; third-party URLs require an explicit tap (`RemoteImage.tsx`, `urls.ts`).
- **Native/JS skew tolerance:** `TerminalScreen.tsx` checks `TurboModuleRegistry.get("RNCWebViewModule")` before lazily requiring `react-native-webview`, falling back to the system browser on older dev-client binaries.

### 2. Mobile keyboard, composer, and thread interaction invariants
- **Single-tree composer & iOS multiline centering:** Collapsed and expanded states of `Composer.tsx` render one JSX tree with conditional styles so React never unmounts the `TextInput` and dismisses the keyboard on focus. The collapsed multiline `TextInput` is sized to one `LINE_HEIGHT` with zero vertical padding so the parent flex row centers it on iOS (which ignores `textAlignVertical` on multiline inputs).
- **Window-measured keyboard offset & in-place menus:** `KeyboardAvoidingScreen.tsx` measures its wrapper's `windowY` via `measureInWindow` for `keyboardVerticalOffset` to account for opaque navigation headers without hardcoded heights. `MenuSheet.tsx` renders as an in-place overlay (not a `<Modal>`, which would steal focus and dismiss the keyboard) and subtracts keyboard height from available downward space.
- **Rendering & animation constraints:** `ComposerToolbarScroller` omits `experimental_backgroundImage` edge fades due to a React Native 0.85 dark-smear rendering bug. `Shimmer.tsx` animates per-glyph opacity from one shared `Animated.Value` with `useNativeDriver: true` since React Native lacks `background-clip: text`.
- **Stream & Git lifecycle detachment:** `ThreadScreen.tsx` keeps a locally started stream attached across the HTTP-POST-to-Convex propagation gap (`activeStreamRunIdRef`), and claims initial-prompt submission in `ThreadStorage` (failing open to `true` on storage errors so new threads are never stranded) detached from React effect cleanup. `GitMenu` mounts `GitMenuBody` only while visible so Git polling runs only when open, and stays open while push/PR requests execute so transport errors remain visible; `useThreadGit` runs workflows on the app-scoped runtime instead of component-scoped `useMutation` because the commit sheet dismisses immediately.

### 3. Web UI architecture and rendering invariants (`apps/web`)
- **Workspace shell persistence:** Deleting the active project navigates directly to the most recent sibling `/project/$projectId` client-side instead of bouncing through `/dashboard`, avoiding unmounting `WorkspaceShell` (`apps/web/src/components/workspace-shell.tsx`).
- **First-prompt route handoff:** Text-only first prompts pass through masked TanStack Router search params (`mask: { ...route, search: {} }`) to avoid leaking prompts into the URL or triggering a second navigation; image-bearing prompts transfer through `sessionStorage` due to size (`apps/web/src/lib/thread-start-navigation.ts`).
- **Diff & markdown rendering:** `pierre-diff-view.tsx` defers mounting diffs >500 changed lines until an idle frame after first paint (and requires explicit click >5,000 lines). `markdown-components.tsx` strips the internal AST `node` prop via `WithNode<P>` before spreading props onto DOM elements, and owns Streamdown table Tailwind styling (because `<Streamdown components={...} />` overrides table elements).
- **CSS tokens & overscroll:** `landing.css` paints `html`/`body` with the paper canvas color so rubber-band overscroll never reveals a mismatched viewport ground. `packages/ui/src/styles/globals.css` keeps operational state tokens distinct from the pink/neutral chart palette.

## Consequences

- Untrusted agent links and images cannot leak IPs or invoke arbitrary OS schemes on mobile, keyboard interactions remain jitter-free, and large diffs/streams preserve responsiveness.
