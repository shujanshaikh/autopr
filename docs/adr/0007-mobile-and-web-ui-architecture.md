# ADR 0007: Mobile and Web UI Architecture and Security Gates

**Status:** Accepted

## Decisions

- Mobile keychain writes run behind a 1-permit semaphore and are uninterruptible, because native iOS Keychain and Android Keystore writes cannot be cancelled (`apps/mobile/src/auth/Session.ts`).
- A failed keychain write during token refresh only warns, because the refreshed session is already live in memory.
- Concurrent token refreshes share one `Deferred`, so one caller's unmount cannot abort a refresh the others are waiting on.
- Mobile pins `expo/fetch` for the HTTP client, because React Native's own `fetch` buffers SSE streams (`apps/mobile/src/runtime.tsx`).
- Mobile uploads a photo when it is picked, not when the message is sent, so Send waits only for what is left. The signed link is requested at Send, because it expires after an hour (`apps/mobile/src/lib/photoUploads.ts`).
- Links in agent messages open behind a confirm alert that shows the raw URL, because agent text can carry lookalike hosts (`confirmOpenExternalUrl`).
- `TerminalScreen` checks the `RNCWebViewModule` TurboModule before requiring `react-native-webview` and falls back to the system browser, because an older dev-client binary can lack the native module.
- The composer renders one tree for its collapsed and expanded states, so React never unmounts the `TextInput` and dismisses the keyboard.
- `MenuSheet` is an in-place overlay, not a `Modal`, because a `Modal` steals focus and dismisses the keyboard.
- `ComposerToolbarScroller` has no `experimental_backgroundImage` edge fades, because React Native 0.85 smears them in dark mode.
- `Shimmer` animates per-glyph opacity on the native driver, because React Native has no `background-clip: text`.
- `ThreadScreen` keeps a locally started stream attached through `activeStreamRunIdRef`, bridging the gap between the POST and Convex catching up.
- `useThreadGit` runs git workflows on the app runtime, not a component-scoped mutation, because the commit sheet dismisses as soon as the user submits.
- Deleting the active project navigates straight to a sibling project, so `WorkspaceShell` stays mounted.
- `landing.css` paints `html` and `body` with the page color, so rubber-band overscroll matches the page.
