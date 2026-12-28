# ADR 0003: Run streaming and forks

**Status:** Accepted. Turns run Autopr's own harness in the worker ([ADR 0011](0011-own-harness-outside-the-vm.md)).

## Decisions

- Web and mobile read every chunk of a turn, including the first, from the indexed GET stream, so Vercel never holds a request open for the length of a turn (`apps/web/src/lib/trigger-chat-transport.ts`).
- Mobile reads a reply through AI SDK's `AbstractChat` and copies it only when the screen shows it, because `readUIMessageStream` deep-copies the whole reply for every chunk (`apps/mobile/src/lib/replyReader.ts`).
- When the phone app goes to the background, mobile drops the request but keeps the reply it has built, and opens a new request at the next chunk when the app returns, because a socket can hang without closing while the phone sleeps. iOS's `inactive` state changes nothing, because it also covers Notification Center and incoming calls (`ReplyConnection` in `apps/mobile/src/lib/agentStream.ts`).
- A user's stop is never reported as a run failure, because Trigger.dev marks a canceled run as both completed and failed and may call `onFailure` on abort (`apps/web/src/trigger/agent.ts`).
- A second or third attempt of the agent task never runs the turn, because it would replay chunks the client already received. It only moves the turn to a new run ([ADR 0011](0011-own-harness-outside-the-vm.md)).
- The web asks for the stream with `merged=1`. The server then joins the deltas that are already waiting and puts a `data-position` chunk before each joined one, holding the index of the last stored chunk in it, so a reconnect continues from the right stored chunk. The position goes first because a drop between the two must repeat the joined chunk, not skip it. Clients that do not send the parameter count every chunk to reconnect, so they get the stored chunks unchanged (`apps/web/src/lib/trigger-agent-stream-server.ts`, `packages/shared/src/run-stream.ts`).
- A fork waits for a Boat snapshot that started after the fork request, because Boat snapshots a running machine only once a minute and an older snapshot misses the parent's latest writes (`packages/agent/src/sandbox/boat.ts`).
- Deleting a thread or project keeps uploaded prompt images, because they belong to the author and other threads can reference them (`packages/backend/convex/lib/cascadeDelete.ts`).
- A turn goes straight to the harness with no separate planning pass. A planner ran before every turn from 2026-11-28 to 2026-11-30 and was removed because the user waited on a second loop before any work started.
- `planningModel`, `autoPlanningModel`, and the `planner` metric role stay in the Convex validators because stored documents carry them and Convex rejects documents that do not match the schema (`packages/backend/convex/lib/projectSettings.ts`, `packages/backend/convex/lib/modelScorecard.ts`).
