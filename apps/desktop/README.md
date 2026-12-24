# Autopr for desktop

A native app for macOS, Windows and Linux, written in Rust with [Rune](https://github.com/anomalyco/rune). There is no browser inside it: Rune draws every pixel on the GPU. A thread runs in one of two places:

- **Boat:** in the cloud, with the same account, GitHub connection and live data as the web app.
- **This computer:** in a folder you choose, with your own model key. No account is needed. Autopr asks before it changes a file or runs a command, unless you pick a wider permission. Commands are not sandboxed.

## Run it

You need [rustup](https://rustup.rs). It installs the right toolchain by itself. On Linux you also need `libxkbcommon-dev`, `libwayland-dev` and a Vulkan driver, and `libxkbcommon-x11-0` if you use X11.

The part that runs threads on this computer is TypeScript, compiled with [Bun](https://bun.sh). Build it first, and again after you change `apps/local`, `packages/agent` or `packages/runner`:

```bash
pnpm install
node apps/local/scripts/compile.mjs
```

```bash
cd apps/desktop
export AUTOPR_CONVEX_URL=https://<your-deployment>.convex.cloud
export AUTOPR_WEB_URL=https://<your-app>
cargo run --release
```

`AUTOPR_CONVEX_URL` has the same value as `VITE_CONVEX_URL` in the web app. Both are public addresses, not secrets. Set them when you build and they are built in; set them when you start the app and they win. Without them the app offers only this computer.

Sign-in needs `autopr://auth/callback` in the WorkOS redirect list, as the mobile app does. Links to `autopr://` reach the app once it is installed from a package.

Threads on this computer need Git, and Git for Windows on Windows. Pull requests from them need the [GitHub CLI](https://cli.github.com), signed in. `AUTOPR_LOCAL_AGENT` points the app at another build of the local process.

## Package it

Build the local process as above; it goes into the package. Install the `rune` command at the revision in `Cargo.toml`, then package for the system you are on:

```bash
cargo install --locked --git https://github.com/anomalyco/rune --rev 60692252b953373ac66b1322550544fcb3999d4f rune-cli
rune bundle --format dmg          # macOS
rune bundle --format win-setup    # Windows
rune bundle --format deb,tar-gz   # Linux
```

The packages are not signed yet, so macOS and Windows warn when you first open them.

## Work on it

```bash
cargo test --features inspect
cargo clippy --all-targets --features inspect
```

`inspect` adds sample screens and Rune's headless tools, so you can take a picture of a screen without a window or an account:

```bash
cargo run --features inspect -- --snap thread.png --scene thread --theme dark --settle
```

`scripts/smoke.sh <app> <picture.png>` starts a built app, checks that it stays open and takes a picture of the screen.

Icons, file icons and color palettes come from the web app. After you change them there, run `node apps/desktop/scripts/tokens.mjs`. With `--check` it only tells you whether they differ.
