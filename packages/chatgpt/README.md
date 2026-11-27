# `@autopr/chatgpt`

AutoPR's internal Login with ChatGPT implementation: the ChatGPT device-code
login and the Codex transport that runs models on the user's own ChatGPT plan.

## Entry points

- `@autopr/chatgpt/server` — Effect services and the `/api/chatgpt/*` handler:
  cookie-backed sessions with encrypted tokens, device login, model discovery,
  and the authenticated `/responses` proxy.
- `@autopr/chatgpt/ai` — an AI SDK provider that sends `/responses` through
  that handler.
- `@autopr/chatgpt/react` — the login hook and the ChatGPT mark.

Access and refresh tokens never leave the server handler.

## Server

Provide `ChatGPTHandler.layer` to the app's runtime and run
`handleChatGPTRequest(request)` from the route. The layer needs:

- `SessionStore` — `layerMemory`, or `layerKeyValue(store)` over a Promise store.
- `SessionCipher` — `layer(secret)`, or `layerConfig` (`LWC_SECRET`).
- `RateLimiter` — `layerDisabled`, `layerFixedWindow({ limit, store })`, or `layerConfig(store)`.
- An `HttpClient`, e.g. `FetchHttpClient.layer`.

`ChatGPTConfig` (OAuth client, Codex endpoints, `LWC_CLIENT_VERSION`) and
`ChatGPTServerConfig` (allowed origins and models) default sensibly; override
them with their `layer*` functions. `makeProxyFetch(request, run)` gives an AI
SDK provider a `fetch` bound to the request's session.
