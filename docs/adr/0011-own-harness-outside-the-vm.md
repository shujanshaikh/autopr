# ADR 0011: Autopr's Own Harness Runs Outside the VM

**Status:** Accepted. Replaces running Claude Code and Codex inside the VM through Boat's prompt API, which was the design from 2026-12-03 to 2026-12-07.

## Decisions

- Turns run Autopr's own model loop in the Trigger.dev worker, and the thread's Boat VM only runs the tools the loop calls. The project owner chose to own the harness instead of driving a vendor's: the loop no longer depends on Boat's prompt API or on a vendor's event format, token counts are real, and the user's API key never enters the VM.
- The worker reads the user's Anthropic or OpenAI key from WorkOS Vault for each turn and calls the provider directly. Machines created under the previous design still hold the key in their environment until they are deleted.
- The model catalog still comes from Boat's public `provider-models` list, because it carries labels, reasoning levels and defaults that neither provider's API returns. A model's id is the name its provider's API knows it by (the list's `sdkId`), and entries without one are dropped (`packages/backend/convex/lib/agentModels.ts`).
- Provider ids are `anthropic` and `openai`, and nothing translates what earlier designs stored: a model choice or favourite that names another provider or an alias is ignored and the default model runs.
- Earlier turns reach the model as text only: what the user and the agent said, without tool calls or their output. The checkout holds what those turns changed, a new turn stays cheap, and tool parts saved by older harnesses never have to be replayed to a provider. `thread_read` pages through the full history.
- The worker reads a thread's history a page at a time and Convex strips earlier messages to their text before returning them, because a Convex function returns at most 16 MiB and a long thread's tool output is larger than that.
- The loop never edits a conversation it has already sent. Claude models from Fable 5.1 on bind each thinking block to the messages before it and reject a request that replays one after an edit, OpenAI drops its reasoning after one, and both lose their prompt cache. The provider trims instead: Claude summarizes the conversation above 200,000 input tokens (models without compaction clear old tool results above 120,000) and OpenAI compacts at the same size. Claude requests also ask the API to drop a mismatched thinking block instead of failing, as a net under bugs.
- A resumed turn is rebuilt without reasoning, because the rebuilt messages cannot be guaranteed identical to what the old worker sent. It starts from the provider's summary when the turn was compacted, and drops old tool traffic only when the saved turn is larger than 600,000 characters.
- Each model gets the request its provider documents for agents (`apps/web/src/lib/agent-model-server.ts`). Claude runs adaptive thinking with summaries shown, an explicit effort, a one-hour cache on the instructions and tools, and a server-side retry of turns its safety classifiers decline. OpenAI gets a cache key per thread. GPT models from 5.4 edit files with OpenAI's `apply_patch` tool, which they are trained on, instead of `edit_file` and `write_file`. The system prompt adds each vendor's own guidance on finishing work and on the final reply.
- A read-only helper runs at low reasoning effort, which both vendors recommend for sub-agents.
- OpenAI calls set `store: false`, so a turn never depends on response items OpenAI keeps for a limited time. Anthropic calls ask for automatic prompt caching.
- A turn moves to a new worker at a step boundary after 45 minutes, because Trigger.dev stops a run at 60 and one tool call may take ten. The new worker rebuilds the conversation from the parts saved in Convex and replays them to its own stream, because the client clears the message when the run changes.
- A worker that dies is replaced the same way when someone next opens the thread. The call that was running is shown to the model as interrupted with an unknown result, because the worker cannot know whether the command finished. A turn stops after three such recoveries or eight hand-overs.
- A failed provider call is never streamed as an error chunk. It is recorded as the run's issue, which is the one place clients show a failed turn.
- Stop cancels the Trigger.dev run, which aborts the model call and the running tool. Stop first marks the thread's turn stopped, and a replacement worker cannot take over a stopped turn, so a turn stopped during a hand-over does not continue; the mark keeps the run id so a retried Stop still finds the worker. The worker is the only writer of a stopped turn's message: it saves what it had done when it is cancelled, and the cancel hook waits for that save because finishing the run revokes the grant it needs.
- A reply the provider cut off at its output limit or content filter fails the turn, because a tool call may have been lost with it.
- The worker keeps the VM awake during a turn, because only Boat's own agent prompts push back a sandbox's auto-stop deadline ([auto-stop](https://docs.boat.dev/long-running-tasks/auto-stop)).
- A write sub-agent runs on a fork of the machine and its patch is applied to the parent when it finishes; the tool call blocks until then, so no task ID has to outlive a request.

## Rejected

- Claude Code and Codex inside the VM through Boat's prompt API: shipped on 2026-12-03 and replaced by this design. It put the user's key in the VM, reported no token counts, and tied turn streaming to Boat's event format.
- Autopr's own runner inside the VM, using the Claude Agent SDK and `codex app-server` as T3 Code does: the loop and the keys would still live in the VM.
- A T3 Code server in every VM: T3 is the reference for the experience, not a dependency.
