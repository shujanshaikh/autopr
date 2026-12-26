# ADR 0008: Tooling, Testing, Build Configuration, and Comment Policy

**Status:** Accepted

## Decisions

- `check.fmt` is `false` in `vite.config.ts`, because the repository has no repo-wide format baseline.
- Every workspace inlines `@effect/vitest`, so tests share `vite-plus/test`'s one bundled instance.
- `testProjects` lets test files share workers, because loading Effect and the Trigger SDK once per file costs more than the tests. A file that calls `vi.mock` or `vi.doMock` keeps its own worker, because its mocks would reach the next file.
- Web tests load the React plugin and compiler. Import devtools, Nitro, Tailwind and TanStack Start only outside Vitest to reduce startup time. Nitro inlines React's CJS entry and leaves a server handle open.
- The web dev watcher ignores `.trigger/**`, because Trigger.dev rewrites `active-runs.json` and the reloads sever live streams.
- Prose comments are banned by the `autopr/no-comments` lint. Decisions go to `docs/adr/`, and workarounds become issues.
- `pnpm check` and `pnpm test` run through Turborepo, which skips work whose inputs passed before, in this worktree or any other. The installed lockfile is an input, so a stale `node_modules` never records a pass for the new one. CI keeps no cache and always runs everything.
- `pnpm check`, `pnpm test` and `pnpm build` share a machine-wide `flock`, because two checks at once need over 8 GB and can get agent sessions killed. When the lock is busy, plain checks and tests try the local Turbo cache. Every test and check task starts with `require-execution.mjs` so a cache miss stops before the work starts. The wrapper then waits for the lock and restarts Turbo to hash the current inputs. A command waits at most ten minutes, then runs anyway. CI and machines without `flock` skip the queue.
- `/` is rendered once per build and served as a static file, so no function and no AuthKit middleware runs for it, and it can never carry a user or a cookie. Only pages that are the same for every visitor may join it, and the build fails if one does not render (`apps/web/src/lib/static-pages.ts`).
