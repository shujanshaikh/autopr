# `@autopr/chatgpt`

AutoPR's internal Login with ChatGPT implementation: the ChatGPT device-code
login and the Codex transport that runs models on the user's own ChatGPT plan.

## Entry points

- `@autopr/chatgpt/server` — the `/api/chatgpt/*` handler: cookie-backed
  sessions with encrypted tokens, device login, model discovery, and the
  authenticated `/responses` proxy.
- `@autopr/chatgpt/ai` — an AI SDK provider that sends `/responses` through
  that handler.
- `@autopr/chatgpt/react` — the login hook and the ChatGPT mark.
- `@autopr/chatgpt/codex-model-limits` — Codex catalog context windows.

Access and refresh tokens never leave the server handler.
