# ADR 0002: Desktop Preview and Terminal

**Status:** Accepted

## Decisions

- Boat's desktop URL carries a secret, must be opened within about ten minutes, and keeps playing once open.
- The web app refetches the desktop URL on an interval shorter than the idle timer, so a viewer never reuses a URL from before a resume.
- ttyd binds to loopback behind a Boat hosted port, so the shell stays off the VM's public IP.
- ttyd starts under `env -i`, so a shell never inherits a project variable that was since removed.
- Boat's hosted-port token does not expire and is returned again on every open, so the client reconnects only when the socket closes.
- `host hide` before starting ttyd rotates the token (verified live), so a leaked terminal URL stops working (`packages/backend/convex/lib/sandboxPreviews.ts`).
- ttyd's `--credential` is rejected, because browsers cannot send HTTP Basic auth on a WebSocket upgrade.
- Viewers keep the sandbox awake only while someone uses one of them: after ten minutes without input they pause until Resume is clicked. They share when the sandbox was last used and awake, so using the browser does not pause the dev server in the terminal beside it.
- The terminal gets those ten minutes even when hidden, and up to an hour while a command prints, because ttyd ends the shell when its socket closes.
- The desktop is a cross-origin page, so the app cannot see input inside it. From the eighth minute a layer over it catches the next mouse movement. The layer is painted at 1% opacity, because Chromium sends the mouse through an unpainted one.
