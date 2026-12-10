# ADR 0008: Tooling, Testing, and Build Configuration

**Status:** Accepted

## Decisions

- Every workspace inlines `@effect/vitest`, so tests share `vite-plus/test`'s one bundled instance.
- Under `VITEST`, `apps/web/vite.config.ts` loads only `viteReact()`, because Nitro inlines React's CJS entry and leaves a server handle open.
- The web dev watcher ignores `.trigger/**`, because Trigger.dev rewrites `active-runs.json` and the reloads sever live streams.
