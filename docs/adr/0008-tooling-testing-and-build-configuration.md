# ADR 0008: Tooling, Testing, Build Configuration, and Comment Policy

**Status:** Accepted

## Decisions

- `check.fmt` is `false` in `vite.config.ts`, because the repository has no repo-wide format baseline.
- Every workspace inlines `@effect/vitest`, so tests share `vite-plus/test`'s one bundled instance.
- Under `VITEST`, `apps/web/vite.config.ts` loads only `viteReact()`, because Nitro inlines React's CJS entry and leaves a server handle open.
- The web dev watcher ignores `.trigger/**`, because Trigger.dev rewrites `active-runs.json` and the reloads sever live streams.
- Prose comments are banned by the `autopr/no-comments` lint. Decisions go to `docs/adr/`, and workarounds become issues.
