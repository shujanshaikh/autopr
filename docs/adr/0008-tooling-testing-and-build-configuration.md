# ADR 0008: Tooling, Testing, Build Configuration, and Comment Policy

**Status:** Accepted

## Context

The monorepo uses `vite-plus` (`vp check`, `vp test`, `vp fmt`), TanStack Start / Nitro, Trigger.dev, E2B templates, and Effect (`@effect/vitest`). Non-obvious build and test constraints previously lived in config comments.

## Decisions

### 1. Comment ban with per-file ratchet (`autopr/no-comments`)
- `lint/no-comments-plugin.mjs` registers `autopr/no-comments` in `vite.config.ts` (`vp check`), banning all prose comments and JSDoc blocks while exempting machine-parsed tooling directives (`@ts-*`, `/// <reference>`, `@vitest-environment`, `oxlint-disable*`, `eslint-disable*`, `biome-ignore`, `prettier-ignore`, `oxfmt-ignore`, `@__PURE__`, `@__NO_SIDE_EFFECTS__`, `@vite-ignore`, coverage ignores, shebangs) and generated files (`**/convex/_generated/**`, `**/routeTree.gen.ts`).
- `lint/comment-ratchet.json` caps allowed comments per file (ratcheted strictly downward via `pnpm run ratchet:comments`; errors if a file drops below its cap without ratcheting or exceeds its cap).
- Non-obvious architectural decisions are recorded under `docs/adr/`, excuse comments become tracked issues, and `.agents/skills/delete-comment/SKILL.md` (`/delete-comment`) documents the repeatable audit workflow.

### 2. Formatter baseline in `vite.config.ts`
- `check: { fmt: false }` disables formatting checks during `vp check` because the repository does not enforce an existing repo-wide formatting baseline; developers run `vp fmt` explicitly when desired.

### 3. Vitest & Vite configuration invariants
- **`@effect/vitest` resolution:** Each workspace `vite.config.ts` aliases `^vitest$` to `vite-plus/test` and inlines `@effect/vitest` in `test.server.deps.inline` because `@effect/vitest` imports `vitest` directly while `vp test` executes against `vite-plus/test`'s bundled instance.
- **Minimal Vitest plugins in `apps/web/vite.config.ts`:** When `process.env.VITEST === "true"`, only `viteReact()` is loaded; loading Nitro and TanStack Start during tests inlines React's CJS entry as ESM and leaves a Vite server handle open after tests exit.
- **Vite file watcher ignore:** `apps/web/vite.config.ts` ignores `**/.trigger/**` because Trigger.dev mutates `active-runs.json` on run start/finish, which would otherwise trigger dev reloads and sever live streams.

### 4. Trigger.dev bundling, E2B template syntax, and crypto compatibility tests
- **Trigger.dev externals:** `apps/web/trigger.config.ts` externalizes `@daytona/sdk`, `busboy`, `e2b`, `form-data`, and `sharp` because native-binary and runtime-loaded packages fail if bundled into Trigger's JS output.
- **Zod schema retention:** `apps/web/src/trigger/agent-chat.ts` keeps `agentChatClientDataSchema` in Zod rather than Effect `Schema` because Trigger.dev's `chat.agent` runtime consumes Zod directly.
- **E2B single-line Dockerfile continuations:** `infra/e2b/autopr/template.ts` collapses backslash-newline continuations into spaces rather than literal newlines because E2B's builder writes `runCmd` strings directly into a generated Dockerfile where raw newlines would split one layer into invalid top-level instructions.
- **Cipher compatibility test oracle:** `packages/chatgpt/test/server/cipher.test.ts` retains a raw WebCrypto reference implementation to guarantee `effect/crypto` preserves wire compatibility with previously persisted session cookies and encrypted tokens.

## Consequences

- `vp check` prevents new comment drift automatically while keeping architectural rationale centralized and discoverable in `docs/adr/`.
