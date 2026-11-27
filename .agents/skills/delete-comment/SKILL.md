---
name: delete-comment
description: Use when auditing, categorizing, and deleting code comments, or when the user invokes `/delete-comment`. Categorizes every comment as Tautology, Stale, Excuse, or Decision Record, files issues for excuses, moves decision records into ADRs under docs/adr/, and ratchets down lint/comment-ratchet.json.
version: "1.0.0"
---

# Delete Comment

Audit code comments in a target file, package, or the full repository, dispose of every non-directive comment according to its category, and lock in progress with the comment ratchet.

## Scope & exemptions

- **Banned by `autopr/no-comments`** (enforced via `pnpm run check` / `lint/no-comments-plugin.mjs`): all prose comments (`//`, `/* ... */`, `{/* ... */}`) and JSDoc blocks (`/** ... */`) in source files.
- **Exempt (keep as-is)**: machine-parsed tooling directives (`@ts-expect-error`, `@ts-ignore`, `@ts-nocheck`, `@ts-check`, `/// <reference ... />`, `@vitest-environment`, `oxlint-disable*`, `eslint-disable*`, `biome-ignore`, `prettier-ignore`, `oxfmt-ignore`, `@__PURE__`, `@__NO_SIDE_EFFECTS__`, `@vite-ignore`, coverage ignores, shebangs) and generated files (`**/convex/_generated/**`, `**/routeTree.gen.ts`).

## Categories and actions

Read every comment in its full code context and assign it to exactly one category:

| Category | Definition | Action |
| --- | --- | --- |
| **Tautology** | Repeats what is already visible from the code, types, or symbol names (including boilerplate JSDoc). | Delete the comment. |
| **Stale** | References removed/renamed code or outdated behavior. | Delete the comment. |
| **Excuse** | Justifies a hacky, fragile, temporary, or workaround implementation (TODO/FIXME/HACK, race workaround, magic delay, swallowed error, brittle cast/shim). | Delete the comment and file a GitHub issue to fix the underlying implementation (group closely related excuses in the same area). |
| **Decision Record** | Documents a non-obvious architectural, protocol, security, platform, or domain invariant that cannot be inferred from code alone. | Delete the comment and record the decision + rationale in an ADR under `docs/adr/`. |

## Workflow

1. **Discover remaining comments**
   ```bash
   pnpm run ratchet:comments -- --stats
   ```
   Or inspect `lint/comment-ratchet.json` to pick a target file or package (or pass a specific path to `vp lint`).
2. **Audit every comment in context**
   Read each target file (or inspect every comment with surrounding lines). Never blindly delete without checking whether a comment hides an Excuse or a Decision Record.
3. **Record Decision Records in `docs/adr/`**
   - Append to an existing topic ADR in `docs/adr/` if one covers the subsystem, or create the next sequential `docs/adr/NNNN-<slug>.md` with Context, Decision, and Consequences sections.
   - Update `docs/adr/README.md` if you add a new ADR file.
4. **File issues for Excuses**
   - File issues in the repository issue tracker explaining the hacky implementation, exact file/symbol references, and the proper fix. Group tightly related excuses in the same area into a single focused issue rather than spamming one-liners.
5. **Delete the comments**
   - Remove the comment text (and empty JSX `{/* ... */}` wrappers) without leaving extra blank lines or touching exempt directives.
   - Do not weaken types or behavior while removing comments.
6. **Ratchet down the baseline**
   ```bash
   pnpm run ratchet:comments
   ```
   The ratchet only moves downward: it lowers counts in `lint/comment-ratchet.json` and removes files that reach `0`. It refuses to raise caps or add new files.
7. **Verify**
   ```bash
   pnpm run check
   pnpm run check-types
   pnpm test
   ```
8. **Report summary**
   Report counts per category (Tautology, Stale, Excuse, Decision Record, Directives kept), ADRs updated/added, issues filed, updated ratchet status, and net lines shed (`git diff --shortstat`).
