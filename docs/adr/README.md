# Architecture Decision Records

Non-obvious architectural, protocol, security, platform, and operational decisions live here instead of inline source comments (enforced by `autopr/no-comments` in `vp check`).

## Index

| ADR | Topic |
| --- | --- |
| [0001](0001-boat-sandboxes-and-lifecycle.md) | Boat Sandboxes, Isolation, and Lifecycle |
| [0002](0002-desktop-computer-use-and-terminal.md) | Desktop, Computer Use, Recordings, and Terminal |
| [0003](0003-agent-runtime-streaming-and-compaction.md) | Agent Runtime, Durable Streaming, Tools, and Compaction |
| [0004](0004-provider-auth-vault-and-codex-grok.md) | Provider Auth, WorkOS Vault, Codex, and Grok Protocols |
| [0005](0005-git-worktrees-and-pull-request-workflows.md) | Git Worktrees, Phased Workflows, and Pull Requests |
| [0006](0006-sandbox-cost-tracking-and-convex-runtimes.md) | Sandbox Cost Tracking and Convex / Effect Runtimes |
| [0007](0007-mobile-and-web-ui-architecture.md) | Mobile and Web UI Architecture and Security Gates |
| [0008](0008-tooling-testing-and-build-configuration.md) | Tooling, Testing, Build Configuration, and Comment Policy |
| [0009](0009-model-run-metrics-and-scorecards.md) | Model Run Metrics and Scorecards |
| [0010](0010-pilots-and-crews.md) | Pilots and Crews |
| [0011](0011-harness-turns-on-boat.md) | Claude Code and Codex Turns on Boat |

## Adding a new ADR

1. Create the next numbered file `docs/adr/NNNN-<slug>.md` (or append to an existing domain ADR when recording an invariant inside that subsystem).
2. State the **Context**, **Decision**, and **Consequences / Rationale** concisely.
3. Update this index table.
