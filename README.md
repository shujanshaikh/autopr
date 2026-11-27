# autopr

This project was created with [Better-T-Stack](https://github.com/AmanVarshney01/create-better-t-stack), a modern TypeScript stack that combines TanStack Start, Convex, and more.

## Features

- **TypeScript** - For type safety and improved developer experience
- **TanStack Start** - Full-stack React framework
- **TailwindCSS** - Utility-first CSS for rapid UI development
- **Shared UI package** - shadcn/ui primitives live in `packages/ui`
- **Convex** - Reactive backend-as-a-service platform
- **Authentication** - WorkOS AuthKit
- **Vite+** - Vite, Vitest, Oxlint, and Oxfmt through the `vp` CLI
- **Turborepo** - Optimized monorepo build system
- **[Sandbox SDK](https://github.com/opencoredev/sandbox-sdk)** - Commands, files, git, the agent's sandbox tools, and the Boat, Freestyle, and Instabox sandboxes, by [OpenCore](https://github.com/opencoredev) (MIT)

## Getting Started

Use Node 24.21.0 from `.node-version` and pnpm 10.33.2 from `packageManager`.
The project installs Vite+ 1.1.0 locally; a global `vp` installation is optional.
First, install the dependencies:

```bash
pnpm install
```

Run the workspace checks and tests:

```bash
pnpm exec vp check
pnpm exec vp run test
pnpm exec vp run check-types
pnpm exec vp run build
```

Tests run from each package to preserve package-relative paths and runner resolution.
`vp check` runs lint and type checks. Formatting is opt-in through `pnpm exec vp fmt`;
the repository does not yet have a consistent formatting baseline.
Generated code such as Convex declarations and the route tree stays generator-owned.

`vp dev` starts Vite directly. For the web server on port 3001, use
`pnpm --filter web exec vp run dev`. `pnpm exec vp run dev` runs the existing
workspace development script, including Convex and the Trigger.dev worker.
`vp run <task>` runs a project script or task; `vp test` runs Vitest directly.
For example, `pnpm --filter web exec vp test run` runs only the web tests.
The workspace build still uses Turbo to preserve its caching and environment policy.
Shared packages export TypeScript source, so they do not need `vp pack` builds.

## Convex Setup

This project uses Convex as a backend. You'll need to set up Convex before running the app:

```bash
pnpm run dev:setup
```

Follow the prompts to create a new Convex project and connect it to your application.

Copy environment variables from `packages/backend/.env.local` to `apps/*/.env`.

### WorkOS AuthKit Setup

- Follow the Convex guide for [adding WorkOS AuthKit to an existing app](https://docs.convex.dev/auth/authkit/add-to-app) and use the **Standard WorkOS team** flow.
- In the WorkOS Dashboard, configure AuthKit redirect URIs and session CORS for the app origin. Local development uses `http://localhost:3001` and `http://localhost:3001/callback`.
- Set `WORKOS_CLIENT_ID` and `WORKOS_API_KEY` on the Convex deployment with `pnpm --filter @autopr/backend exec convex env set`.
- Set `WORKOS_CLIENT_ID`, `WORKOS_API_KEY`, `WORKOS_COOKIE_PASSWORD`, `WORKOS_REDIRECT_URI`, and `VITE_CONVEX_URL` in `apps/web/.env`.
- Set `WORKOS_CLIENT_ID` in `packages/backend/.env.local` for local Convex auth config evaluation.

### Vercel + Convex deployment

This repo's Vercel project is configured with `apps/web` as the project root, so a normal Vercel build only bundles the TanStack Start app. Convex functions and `packages/backend/convex/auth.config.ts` are deployed separately by the Convex CLI.

`apps/web/vercel.json` makes Vercel run:

```bash
pnpm run build:vercel
```

That script delegates to:

```bash
pnpm --filter @autopr/backend run deploy:vercel
```

which runs `convex deploy --cmd "pnpm --filter web build" --cmd-url-env-var-name VITE_CONVEX_URL`. This deploys Convex first, then builds the web app with the Convex deployment URL injected into `VITE_CONVEX_URL`.

For production deploys, configure Vercel with:

- `CONVEX_DEPLOY_KEY`: a production deploy key from the Convex dashboard.
- `WORKOS_CLIENT_ID`, `WORKOS_API_KEY`, `WORKOS_COOKIE_PASSWORD`, and `WORKOS_REDIRECT_URI`: the WorkOS values for the same WorkOS environment used by the Convex deployment.
- `TRIGGER_SECRET_KEY`: the Trigger.dev environment secret used by the Vercel routes to start, inspect, stream, and cancel agent runs.
- Any app runtime secrets such as `AI_GATEWAY_API_KEY`, `DAYTONA_API_KEY`, `DAYTONA_API_URL`, and `E2B_API_KEY`.
- `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`: the **Autopr** GitHub App with repository Contents read/write access, plus read access to Checks, Commit statuses, Actions and Issues and read/write access to Pull requests for PR autopilot and its review agent. Configure it for installation on any account and see [PR autopilot](#pr-autopilot) for its webhook. The private key may be GitHub's downloaded PKCS#1 PEM, PKCS#8 PEM, escaped-newline PEM, or base64-encoded PEM. Users install or configure Autopr from the GitHub connection and sandbox screens, selecting only the repositories they want Autopr to open. Sandbox Git commands use one-repository installation tokens instead of the user's broad OAuth token.
- Optionally, `DAYTONA_DOMAIN_ALLOW_LIST`: a comma-separated Daytona egress domain allow-list. If omitted, sandboxes have normal outbound internet access so the desktop browser works like a regular browser.

Also make sure the Convex deployment itself has `WORKOS_CLIENT_ID`, `DAYTONA_API_KEY`, and `E2B_API_KEY` set, plus the provider URL or template overrides when customized. `WORKOS_CLIENT_ID` must match the WorkOS AuthKit client ID used by the web app. If the web bundle uses one WorkOS app but the Convex deployment was never deployed or has a different `WORKOS_CLIENT_ID`, the browser will reconnect but Convex will log `No auth provider found matching the given token`.

### PR autopilot

Threads that open a pull request keep working on it until CI is green, review is clean and there are no conflicts ([ADR 0005](docs/adr/0005-git-worktrees-and-pull-request-workflows.md)). To turn it on:

1. Generate the server signing key once:

   ```bash
   node -e 'const {generateKeyPairSync}=require("crypto");const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"P-256"});console.log(privateKey.export({type:"pkcs8",format:"pem"}).replace(/\n/g,"\\n"));console.log(JSON.stringify({keys:[{...publicKey.export({format:"jwk"}),alg:"ES256",use:"sig",kid:"autopr-server"}]}))'
   ```

   Set the first line as `AUTOPR_SERVER_JWT_PRIVATE_KEY` in Vercel and Trigger.dev, and the JSON line as `AUTOPR_SERVER_JWKS` on the Convex deployment.
2. In the GitHub App settings, enable the webhook with URL `https://<your-app>/api/github/webhook`, a random secret, and these events: Check suite, Check run, Status, Pull request, Pull request review, Pull request review comment, Pull request review thread, Issue comment, Push. Set the same secret as `GITHUB_WEBHOOK_SECRET` in Vercel.
3. Give the Trigger.dev environment `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` too: the autopilot task reads the PR, pushes fixes and starts turns from there.

### Trigger.dev agent runtime

The frontend and authenticated API routes stay on Vercel. Agent-start routes persist the turn in Convex, call Trigger.dev, and return `202` immediately with the Trigger.dev run ID. The browser then consumes the task's indexed realtime stream and can reconnect from its last chunk.

Set `TRIGGER_PROJECT_REF` while running the Trigger.dev CLI. Configure the following in the matching Trigger.dev environment (or sync them from the Vercel project):

- `VITE_CONVEX_URL`
- `WORKOS_CLIENT_ID`, `WORKOS_API_KEY`, `WORKOS_COOKIE_PASSWORD`, and `WORKOS_REDIRECT_URI`
- `LWC_SECRET` (or `LOGIN_WITH_CHATGPT_SECRET`) and any other Login with ChatGPT settings used by the web app
- `DAYTONA_API_KEY`, plus `DAYTONA_API_URL` and `DAYTONA_SNAPSHOT` when customized
- `E2B_API_KEY`, plus `E2B_TEMPLATE` when customized
- Optionally, `E2B_DOMAIN_ALLOW_LIST`: a comma-separated E2B egress domain allow-list. Set it in Trigger.dev, Convex, and every other process that creates E2B sandboxes. If omitted, E2B sandboxes have normal outbound access.

#### Other sandbox providers

Projects can also run on Boat, Freestyle, or Instabox through [Sandbox SDK](https://github.com/opencoredev/sandbox-sdk). Set the provider's API key (`BOAT_API_KEY`, `FREESTYLE_API_KEY`, or `INSTABOX_API_KEY`) in Trigger.dev, Convex, and the web app.

These providers start from the provider's base image, which ships Bash, Git, and Python, and the repository lives under `/workspace` (`/home/user` on Boat, which snapshots it on stop, and `/data/workspace` on Instabox). They run the same agent tools as Daytona and E2B: Sandbox SDK's `run`, `read_file`, `write_file`, `edit_file`, and background-process tools. They have no desktop, computer use, previews, project environment variables, or cost tracking. Stop keeps the sandbox's disk and Start resumes it. Boat has no pause, so Stop saves the disk through Boat's API and Start resumes from it.

Desktop interaction uses the same CUA gateway inside both providers and never uses E2B's computer-use tool. Build or update the Daytona `autopr-cua` snapshot with [`infra/daytona/autopr/README.md`](infra/daytona/autopr/README.md), and build the E2B `autopr` template with [`infra/e2b/autopr/README.md`](infra/e2b/autopr/README.md). Both images include the pinned browser, desktop, CUA, and terminal runtimes.

The root development command starts the web app, Convex, and the Trigger.dev task worker together:

```bash
pnpm run dev
```

To run only the Trigger.dev worker, use `pnpm --filter web run trigger:dev`.

Deploy in this order so every boundary is available during the rollout: Convex schema/functions, the Trigger.dev task, then the Vercel frontend.

```bash
pnpm --filter @autopr/backend run deploy
pnpm --filter web run trigger:deploy
```

After those complete, deploy or promote the Vercel application normally.

Open [http://localhost:3001](http://localhost:3001) in your browser to see the web application.
Your app will connect to the Convex cloud backend automatically.

## Repository setup script

Commit a shell script at `.autopr/setup.sh` to prepare a workspace before the agent starts, for example:

```sh
pnpm install --frozen-lockfile
```

Before a thread's first step, Autopr runs it with `bash` from the repository root (or the thread's worktree) and records the result in that workspace's Git directory. Later turns skip it until the script changes, and the agent is told setup already ran instead of reinstalling dependencies. A failed setup is retried on the next turn, and its log tail is shown to the agent. Setup has a 15-minute limit.

## UI Customization

React web apps in this stack share shadcn/ui primitives through `packages/ui`.

- Change design tokens and global styles in `packages/ui/src/styles/globals.css`
- Update shared primitives in `packages/ui/src/components/*`
- Adjust shadcn aliases or style config in `packages/ui/components.json` and `apps/web/components.json`

### Add more shared components

Run this from the project root to add more primitives to the shared UI package:

```bash
npx shadcn@latest add accordion dialog popover sheet table -c packages/ui
```

Import shared components like this:

```tsx
import { Button } from "@autopr/ui/components/button";
```

### Add app-specific blocks

If you want to add app-specific blocks instead of shared primitives, run the shadcn CLI from `apps/web`.

## Project Structure

```
autopr/
├── apps/
│   ├── web/         # Frontend application (TanStack Start)
├── packages/
│   ├── ui/          # Shared shadcn/ui components and styles
│   ├── backend/     # Convex backend functions and schema
│   │   ├── convex/    # Convex functions and schema
│   │   └── .env.local # Convex environment variables
```

## Available Scripts

- `pnpm run dev`: Start all applications in development mode
- `pnpm run build`: Build all applications
- `pnpm run dev:web`: Start only the web application
- `pnpm run dev:setup`: Setup and configure your Convex project
- `pnpm run check-types`: Check TypeScript types across all apps
- `pnpm --filter web run trigger:dev`: Run the Trigger.dev agent worker locally
- `pnpm --filter web run trigger:deploy`: Deploy the Trigger.dev agent task
