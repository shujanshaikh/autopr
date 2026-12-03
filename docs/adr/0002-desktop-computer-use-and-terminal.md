# ADR 0002: Desktop, Computer Use, Recordings, and Terminal

**Status:** Accepted. §1–2 and the computer-use mini preview in §3 are superseded by [ADR 0011](0011-harness-turns-on-boat.md): the `computer` tool and recordings are removed.

## Context

Boat's stock image runs an X session on `:0` (Xorg, openbox, Chrome) with `xdotool`, `wmctrl`, `scrot`, `xclip`, and `ffmpeg` installed, and Boat serves a desktop stream and HTTPS hosted ports for every sandbox. Autopr previously shipped its own desktop image, an in-VM CUA gateway, a noVNC client with stream recovery, and signed preview proxies for Daytona and E2B. None of that is needed on Boat.

## Decisions

### 1. Computer use runs as commands in the VM
- Each computer action is one sandbox command with `DISPLAY=:0` (`packages/agent/src/sandbox/desktop.ts`): `scrot --pointer` plus `xdotool getdisplaygeometry`/`getmouselocation` for an observation, `xdotool` for pointer and keys, `wmctrl -lGx` for windows, `xclip` for the clipboard, and `setsid -f google-chrome-stable` for `open_url`. There is no daemon to install, start, or recover; readiness is `xdotool getdisplaygeometry` succeeding, cached for a minute.
- Typed text and clipboard text are written to a temporary file that `xdotool type --file` or `xclip` reads, and URLs travel as an environment variable (`AUTOPR_URL`), so none of them sit in the command line or hit the kernel's 128 KiB argument limit; key names map to X keysyms and anything outside `[A-Za-z0-9_]` is refused (`keyCombination`).
- The tool contract is unchanged: one strict action per call, every visible action returns a fresh observation, coordinates are relative to the latest returned image and must name its `observationId`, and crops and window zooms persist (`packages/agent/src/tools/computer.ts`, `computer-observation.ts`). Actions are serialized per tool; an action that outlives its 120-second budget fails to the caller but holds the queue until it settles, so the next action never overlaps on X11.

### 2. Recordings are ffmpeg files in the VM
- `start_recording` runs `ffmpeg -f x11grab` detached under `setsid` and writes a JSON metadata file beside the video in `/home/user/.autopr/recordings`; `stop_recording` sends SIGINT, waits for ffmpeg to exit, refuses a video `ffprobe` cannot read (ffmpeg died before finishing it), and records duration and size. The backend uploads a completed recording by reading the file through the Sandbox SDK (`packages/backend/convex/lib/recordingUploads.ts`). `DEMO_RECORDING_TYPE` is `demo_recording`.

### 3. The desktop viewer is Boat's stream in an iframe
- `projectActions.getDesktopPreview` wakes the sandbox and returns Boat's `POST /sandboxes/{id}/desktop` URL. It is secret-bearing (the token sits in the fragment) and must be opened within 10 minutes; an open stream keeps playing. The web app embeds it with `overlay=0` and the app's theme, and asks for a new URL whenever the viewer is shown more than a minute after the last one, or on retry. A minute is shorter than the two-minute idle timer, so a viewer reopened after the VM may have stopped and resumed never reuses a URL from before the resume (`apps/web/src/components/thread/sandbox-desktop.ts`, `sandbox-desktop-view.tsx`). The mini preview beside a computer-using turn is the same iframe with pointer events off.

### 4. The terminal is one loopback ttyd behind a hosted port
- `projectActions.getTerminalPreview` starts ttyd 1.7.7 (downloaded and checksum-verified on first use) on port 7681 bound to `lo` with `--url-arg`, then hosts the port through `POST /sandboxes/{id}/host` with `localhost: true` (`packages/backend/convex/lib/sandboxPreviews.ts`). Binding to loopback keeps the shell off the VM's public IP. ttyd starts under `env -i` with only `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, and a fixed `PATH` (none taken from the project environment), under a `flock` so concurrent opens start it and rotate its token once, so a shell never inherits a project variable that was since removed; each shell sources the current file itself.
- The web terminal connects xterm.js straight to `wss://…/ws?_token=…&arg=<directory>`. ttyd starts a fresh login shell per connection that `cd`s into the `arg` directory and sources the project environment, so each tab is its own shell. Boat's hosted-port token does not expire on its own and is returned again on every open while ttyd runs, so the client only reconnects when the socket closes or the user asks, keyed by the reconnect attempt rather than the URL. Boat's resume is warm (processes and the hosted relay survive a stop, verified live), so ttyd runs with `--exit-no-conn` and exits when its last client disconnects, and an open that finds ttyd running with no connection for over a minute (its client never arrived) restarts it. Whenever ttyd is not running, the next open runs `host hide 7681` before starting it, so Boat issues a new token and every earlier terminal URL stops working (verified live). A leaked URL therefore stops working once every terminal on that machine has closed; a VM only idle-stops after that, because a connected terminal keeps it awake. ttyd's own `--credential` is not used because it requires HTTP Basic auth on the WebSocket upgrade, which browsers cannot send. A connected terminal, even in a hidden tab, and a visible desktop keep the sandbox awake through `refreshDesktopActivity` every minute, on web and mobile.

## Consequences

- No images to build or roll out: the computer, desktop, recordings, and terminal all run on Boat's stock VM.
- Desktop programs survive a stop and resume, because Boat's resume is warm; ttyd exits on its own once no terminal is connected.
