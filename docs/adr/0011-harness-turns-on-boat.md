# ADR 0011: Claude Code and Codex Turns on Boat

**Status:** Accepted

## Decisions

- Turns run Claude Code or Codex through Boat on the user's own API keys, because vendor terms forbid hosting a user's subscription token and keeping parity with the vendors' own coding agents is a losing race.
- Boat's `PATCH` cannot change a sandbox's environment, so a key change stops and resumes the VM with the new keys (`replaceBoatSandboxEnv`), and forks get the keys passed explicitly.
- The turn writes `~/CLAUDE.md` importing the repository's `AGENTS.md` and `CLAUDE.md`, because the harness's working directory is `/home/user`, not the repository (`harnessHomeCommand`).
- The worker replays a prompt's event stream from the start every time, because event ids repeat and a cursor resume misses later updates to earlier events.
- Harness events fold into the existing UI chunk wire format, so web and mobile render harness turns with no change.
- A turn hands over to a fresh task at 50 minutes, because Trigger.dev stops a run at 60.
- Recovery of a dead worker is lazy: an unviewed thread whose worker died stays live until someone opens it.
- Stop also interrupts the Boat prompt; Boat reports that as a failure, and the worker records it as a stop.
- MCP tool input schemas are top-level objects and numbers use `Schema.Finite`, because Claude Code rejects the whole tool list otherwise.
- Codex runs through the same path but is not yet verified live.
- Write-task forks orphaned by a harness that never calls `task_wait` are not collected; they auto-stop on Boat's idle timer.

## Boat stays the runner until a trigger says otherwise

- A three-model review compared Boat's integrated agents with our own runner using the Claude Agent SDK and `codex app-server`, as T3 Code does, and chose Boat. Only a running Boat agent prompt pushes back a sandbox's auto-stop deadline ([auto-stop](https://docs.boat.dev/long-running-tasks/auto-stop)), so an own runner would need its own VM-lifetime management and a sweep for VMs left running.
- Switch one provider to an own runner when any of these happens:
  - that provider's turns through Boat lose or duplicate output, or lose tool detail, in ways the event fold cannot fix;
  - a Boat harness update breaks the mapping even with pinned versions;
  - real token and cost reporting becomes a requirement;
  - a vendor feature Boat does not pass through becomes necessary.
- The smallest such runner:
  - a pinned, bundled Node file in the setup snapshot, started as a detached command per turn with the keys in that command's environment;
  - monotonic NDJSON read by byte offset;
  - interrupt and steer as short commands;
  - the same `/api/mcp` registration;
  - a bounded TTL extension during the turn.
- From T3 copy only the SDK message mapping and the app-server framing. Leave approvals, plan mode and history import.
- The worker reaches Boat only through `promptHarness`, `harnessEvents`, `harnessPromptStatus` and `interruptHarness`. A second runner replaces those four functions and nothing else.
