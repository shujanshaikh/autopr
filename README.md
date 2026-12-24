# Autopr

Describe a change, close the laptop, and come back to a pull request.

Autopr is an open-source cloud coding agent for web, desktop and mobile. Each thread gets its own cloud machine, and you bring your own keys.

[autopr.app](https://autopr.app)

![An Autopr thread with the agent's summary, its diff and the pull request it opened](apps/web/public/images/landing/app-thread.webp)

## What it does

- **Threads:** each one has its own machine and branch, with live diffs, a terminal and a desktop.
- **Pull requests:** the agent opens them as you, then keeps working until CI is green, review is clean and there are no conflicts.
- **Pilots:** a long-lived thread that starts other threads, reviews their work and tells you only what needs you.
- **Subagents:** a thread can split off work to helpers that run beside it.
- **On your computer:** the desktop app also runs the same agent in a folder of yours, without a cloud machine or an account.

## What you need

- An [Anthropic](https://platform.claude.com/settings/keys) or [OpenAI](https://platform.openai.com/api-keys) API key. It never enters a thread's machine.
- A [Boat](https://boat.dev) account, which runs the machines and bills you directly.
- A GitHub account.

Connect all three in Settings.

## How it works

1. The web, desktop or mobile app saves your message in [Convex](https://convex.dev), which keeps every client live.
2. A [Trigger.dev](https://trigger.dev) worker runs Autopr's own agent loop and calls the model with your key.
3. The agent's tools read, edit and run code in the thread's Boat machine.

The reasons behind the design are in the [decision records](docs/adr/README.md).

## Prepare your repository

Commit a `.autopr/setup.sh` and Autopr runs it before the agent starts, and again only when it changes:

```sh
pnpm install --frozen-lockfile
```

## Development

Use the Node version in `.node-version` and pnpm 10.

```bash
pnpm install
pnpm dev:setup   # create your Convex project
pnpm dev         # web, mobile, Convex and the Trigger.dev worker
```

Before the first `pnpm dev`, set up the services and keys in the [self-hosting guide](docs/self-hosting.md). The web app runs on [localhost:3001](http://localhost:3001).

Before you open a pull request:

```bash
pnpm check
pnpm test
```

| Path | What it holds |
| --- | --- |
| `apps/web` | Web app, API routes and Trigger.dev tasks |
| `apps/desktop` | [Desktop app](apps/desktop/README.md) for macOS, Windows and Linux |
| `apps/local` | The process that runs threads on your own computer, inside the desktop app |
| `apps/mobile` | [Expo app](apps/mobile/README.md) |
| `packages/agent` | Agent loop, tools and machines |
| `packages/runner` | Models, Git and prompts shared by the worker and the local process |
| `packages/backend` | Convex schema and functions |
| `packages/shared` | Code shared by web, mobile and backend |
| `packages/ui` | Shared components and design tokens |

## License

[MIT](LICENSE)
