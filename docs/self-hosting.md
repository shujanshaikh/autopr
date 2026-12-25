# Self-hosting Autopr

Autopr needs six services: Convex, WorkOS, GitHub, Boat, Cloudflare R2 and Trigger.dev. The web app deploys to Vercel. Local development uses the same services, without Vercel.

## Where variables go

| Place | Local development | Production |
| --- | --- | --- |
| **Convex** | `pnpm --filter @autopr/backend exec convex env set NAME` | the same, with `--prod` |
| **Web** | `apps/web/.env` | Vercel project settings |
| **Trigger.dev** | `apps/web/.env` | Trigger.dev environment settings |

| Variable | Convex | Web | Trigger.dev |
| --- | :-: | :-: | :-: |
| `WORKOS_CLIENT_ID` | ✓ | ✓ | ✓ |
| `WORKOS_API_KEY`, `WORKOS_COOKIE_PASSWORD`, `WORKOS_REDIRECT_URI` | | ✓ | ✓ |
| `VITE_CONVEX_URL` | | ✓ | ✓ |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` | | ✓ | ✓ |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` | | ✓ | ✓ |
| `GITHUB_WEBHOOK_SECRET` | | ✓ | |
| `AUTOPR_SERVER_JWT_PRIVATE_KEY` | | ✓ | ✓ |
| `AUTOPR_SERVER_JWKS` | ✓ | | |
| `AUTOPR_ENV_SECRET` | ✓ | | |
| `BOAT_OAUTH_CLIENT_ID`, `BOAT_OAUTH_CLIENT_SECRET` | ✓ | | |
| `R2_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | ✓ | | |
| `TRIGGER_SECRET_KEY` | | ✓ | |

Never put a secret in a variable that starts with `VITE_` or `EXPO_PUBLIC_`: those ship to the client.

## Set up each service

For local development, use `http://localhost:3001` wherever a URL below says `https://<your-app>`. GitHub cannot reach localhost, so webhooks need a tunnel.

### Convex

Run `pnpm dev:setup` and follow the prompts. Use the deployment URL as `VITE_CONVEX_URL`.

Set `AUTOPR_ENV_SECRET` to a long random string before anyone saves an environment variable. It encrypts them, so never change it.

### WorkOS

1. Follow Convex's guide to [add AuthKit to an existing app](https://docs.convex.dev/auth/authkit/add-to-app), using the **Standard WorkOS team** flow.
2. Add the redirect URIs `https://<your-app>/callback`, `http://localhost:3001/callback` and, for mobile, `autopr://auth/callback`. `WORKOS_REDIRECT_URI` is the one for the environment you are setting up.
3. Allow your app's origins in the session CORS settings, including `http://localhost:3001`.
4. Keep the `client_id`, `sub`, `sid` and `exp` claims in access tokens.
5. Also put `WORKOS_CLIENT_ID` in `packages/backend/.env.local`.

`WORKOS_CLIENT_ID` must be the same everywhere. If it differs, Convex logs `No auth provider found matching the given token`.

### ChatGPT plan usage (optional)

WorkOS signs users into Autopr. On the website, **Settings → Models → Continue with ChatGPT** connects a subscription for GPT runs, reviews and related text generation. A user can keep an API key saved and choose which source to charge for new runs. A usage limit pauses plan requests until the user resumes them or selects another source.

**Device sign-in** is available by default when no website client is configured. It uses the [Login with ChatGPT SDK](https://github.com/opencoredev/login-with-chatgpt) and the public Codex client. Users approve a one-time code at OpenAI. Autopr and ChatGPT must have the same verified email to prevent another user from linking the approval to their account. They may need to [enable device code login](https://developers.openai.com/codex/auth/#preferred-device-code-authentication-beta) in their account or workspace. Autopr stores refreshable credentials in WorkOS Vault so its cloud worker can run agents. Disconnect removes them from Autopr and requests revocation from OpenAI.

The SDK relies on Codex endpoints that can change. The Models page shows five-hour and weekly allowances only when Codex reports them. Missing usage data does not block inference. Set `CHATGPT_DEVICE_LOGIN=false` in both the web and Trigger.dev environments to disable this path. Check permission for your hosted deployment with OpenAI before enabling user access. [OpenAI’s open-source registration guide](https://developers.openai.com/siwc/token-sharing-open-source) describes a separate flow for local apps.

**Registered website OAuth** takes precedence for new connections when both server variables below are set. [Request hosted access](https://openai.com/form/sign-in-with-chatgpt-interest/) for `resource.invoke` and `chatgpt.tokens.use.direct` on `https://api.openai.com/v1`. Configure the web app and Trigger.dev with the same values.

- `CHATGPT_CLIENT_ID` is the approved website client ID.
- `CHATGPT_REDIRECT_URI` is the exact registered callback, such as `https://autopr.app/api/harness/chatgpt`.
- Set `CHATGPT_CLIENT_SECRET` only for confidential clients using `client_secret_basic`.

Website OAuth connections use [ChatGPT usage settings](https://chatgpt.com/settings/usage) for limits and resets. To change connection types, disconnect first and sign in again.

### GitHub App

Create a GitHub App that any account can install.

- **Permissions:** read and write for Contents and Pull requests; read for Actions, Checks, Commit statuses and Issues.
- **Callback URL:** `https://<your-app>/api/github/authorize/callback`
- **Expire user authorization tokens:** on
- **Request user authorization (OAuth) during installation:** off
- **Webhook URL:** `https://<your-app>/api/github/webhook`, with a random secret that you also set as `GITHUB_WEBHOOK_SECRET`
- **Webhook events:** Check run, Check suite, Issue comment, Pull request, Pull request review, Pull request review comment, Pull request review thread, Push, Status

`GITHUB_APP_PRIVATE_KEY` accepts the PEM file GitHub gives you, as is, with escaped newlines or base64-encoded.

### Server signing key

Pilots and pull request autopilot use this key to act as a thread's owner while the owner is away. Generate it once:

```bash
node -e 'const {generateKeyPairSync}=require("crypto");const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"P-256"});console.log(privateKey.export({type:"pkcs8",format:"pem"}).replace(/\n/g,"\\n"));console.log(JSON.stringify({keys:[{...publicKey.export({format:"jwk"}),alg:"ES256",use:"sig",kid:"autopr-server"}]}))'
```

The first line is `AUTOPR_SERVER_JWT_PRIVATE_KEY`. The second is `AUTOPR_SERVER_JWKS`.

### Boat

Register an OAuth app and set the client ID and secret it returns:

```bash
boat app create "Autopr" --redirect-uri https://<your-app>/api/boat/callback
```

Each user connects their own Boat account in Settings → Sandboxes. There is no machine image to build. Saved setup snapshots need a paid Boat plan; on the trial, machines start from Boat's stock image.

### Cloudflare R2

R2 stores uploaded images and screenshots. Create a bucket and an API token with **Object Read & Write**, then add a CORS policy that allows `GET` and `PUT` with the `Content-Type` header from your app's origins.

### Trigger.dev

Create a project and set `TRIGGER_PROJECT_REF` in `apps/web/.env`. Without it, the CLI targets the hosted Autopr project.

## Deploy

Deploy in this order, so each part finds what it depends on:

```bash
pnpm --filter @autopr/backend run deploy
pnpm --filter web run trigger:deploy
```

Then deploy the Vercel project, with `apps/web` as its root and `CONVEX_DEPLOY_KEY` set to a production deploy key. Its build deploys Convex again, then builds the web app against that deployment. The build also renders the landing page, which needs the four `WORKOS_` variables; Vercel passes them to builds by default.

For the mobile app, see its [README](../apps/mobile/README.md).
