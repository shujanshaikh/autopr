# ADR 0012: Code Mode and Automations

**Status:** Accepted

## Decisions

- Code Mode is part of the harness, as in [OpenCode](https://github.com/anomalyco/opencode): the `execute` tool runs JavaScript whose `tools.<name>(input)` calls are the harness's own tools. An automation is the same Code Mode on a timer. The project owner asked for OpenCode's design after a first version ran scripts beside the harness with two tools of their own.
- An automation's code returns nothing, or OpenCode's `{ state?, done?, send? }`. A model is called only when it returns `send`, so a run that finds nothing costs no tokens.
- The tools that edit files stay direct calls, because the thread shows their diffs, and `sub-agent` does too.
- `github`, a GET inside the project's repository with the user's own token, exists only in Code Mode. It lets an automation check CI without waking the thread's VM. Code gets no fetch: a request from the worker would come from inside the platform's network, and `curl` through `run` leaves from the user's VM instead.
- An automation gets the read-only machine tools and `github`. It gets no automation or crew tools, because code that could start turns itself would get around the prompt limit.
- Code runs in QuickJS compiled to WebAssembly inside the Trigger.dev worker. The worker holds the platform's secrets and Node's `vm` module is not a security boundary. Each run gets a new WebAssembly instance, so one user's code shares no memory with another's. OpenCode's interpreter, `@opencode/codemode`, was not taken because it supports only part of JavaScript.
- Where Autopr differs from OpenCode: an automation's prompt waits until a busy thread is free instead of joining the running turn, because the harness cannot take a message mid-turn; and creating one asks for no permission, because a thread's VM is already its sandbox. `send.to`, shell and prompt actions, and MCP event triggers are not built.
- A prompt for a busy thread is saved with the automation's new state and delivered later without running the code again.
- One task ticks every minute and claims due automations from Convex, instead of one Trigger.dev schedule per automation: Trigger.dev limits schedules per plan, and pausing or deleting a row in Convex needs no second system kept in step. The tick advances `nextRunAt` in the same mutation that claims the run, so a run is never claimed twice.
- An automation pauses itself after five failures in a row or 24 prompts in 24 hours, which guards the user's model spend against code that always sends.
- An automation's prompt does not count as the user's message, so it does not reset a Pilot's or autopilot's limit on turns without the user.

## Rejected

- Scheduled prompts: they call the model on every run.
- Running code in the thread's VM: it would wake a paid VM for every check and need the GitHub token there.
- `isolated-vm`: a native module the Trigger.dev image would have to build.
