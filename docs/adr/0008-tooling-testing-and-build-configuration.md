# ADR 0008: Tooling, Testing, Build Configuration, and Comment Policy

**Status:** Accepted

## Decisions

- `check.fmt` is `false` in `vite.config.ts`, because the repository has no repo-wide format baseline.
- Every workspace inlines `@effect/vitest`, so tests share `vite-plus/test`'s one bundled instance.
- `testProjects` lets test files share workers, because loading Effect and the Trigger SDK once per file costs more than the tests. A file that calls `vi.mock` or `vi.doMock` keeps its own worker, because its mocks would reach the next file.
- Under `VITEST`, `apps/web/vite.config.ts` loads only `viteReact()`, because Nitro inlines React's CJS entry and leaves a server handle open.
- The web dev watcher ignores `.trigger/**`, because Trigger.dev rewrites `active-runs.json` and the reloads sever live streams.
- Prose comments are banned by the `autopr/no-comments` lint. Decisions go to `docs/adr/`, and workarounds become issues.
