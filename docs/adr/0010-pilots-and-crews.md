# ADR 0010: Pilots and Crews

**Status:** Accepted

## Context

Pilots follow the model Capy calls Captains (https://docs.capy.ai/captains). Work bigger than one thread (a feature with several pull requests, a queue of bug reports) needs one long-lived agent that starts threads, reads their results, and tells the user only what needs them. Sub-agents (ADR 0003) end with the turn and share one branch, so they cannot hold that role.

## Decisions

### 1. A Pilot is a thread, a crew is a pointer
- A Pilot is a thread with a `pilot` field (face, owner organization, archive time, automatic-turn counter). Its name is the thread title. It keeps everything a thread has: history, model, machine, tools.
- A crew thread is a regular thread with `pilotThreadId` (`by_pilot` index). It must be in the Pilot's project, cannot be a Pilot or a side thread, and belongs to one crew at a time. Promote, demote, archive, and crew membership are plain mutations in `packages/backend/convex/pilots.ts`.
- A Pilot and each crew thread are ordinary threads, so each has its own machine and branch (ADR 0001), as Capy's Captains and crew threads do. Machines share no files; the Pilot's Drive is the only thing a crew has in common. A Pilot's machine sleeps between turns like any other.
- A crew thread starts from the project's base branch as it is when the thread starts. Stacking one crew thread on another's branch is not built: a thread's base branch is fixed, so the dependent thread would be stranded when the first pull request merges and GitHub deletes its branch. The Pilot runs dependent work in sequence instead: it lists the merge under "Needs you" and starts the second thread when the user says the first pull request merged or a later turn shows it. Nothing wakes a Pilot on a merge.
- A Pilot's checkout is a reading copy that never moves on its own. At the start of a Pilot's turn the agent task fetches the base branch on the Pilot's machine (`pilotBaseNote`, as the owner, like the crew tools) and tells the Pilot how many commits its checkout lacks and how to read them (`git show`, `git grep` on `origin/<base>`). It runs in the task, not in the request that starts the turn, so it cannot run for a turn that is refused or hold a launch past its reservation. The fetch only updates `refs/remotes/origin/<base>`: it never moves the working tree, which a side thread may be using, and never writes `FETCH_HEAD`, which a pull on the same machine reads. The task waits at most 30 seconds for the whole check, including loading the thread and waking the machine, without waiting for the fetch's cleanup; `git` itself is stopped 20 seconds after it starts. A failed check never stops the turn.
- Deleting or demoting a Pilot returns its crew to the thread list and deletes its Drive. Archiving only stops the wakes and hides the crew in the sidebar; crew threads keep their own state. Archive and unarchive go through the thread API route (like the autopilot toggle), so unarchiving wakes the Pilot for reports that arrived meanwhile. A working thread cannot join a crew, because a turn that mounted one Pilot's Drive would save those files into another's.

### 2. Crew tools run as the owner, behind a port
- The Pilot gets seven tools (`crew_list`, `crew_start`, `crew_message`, `crew_read`, `crew_add`, `crew_release`, `crew_open_pr`). `packages/agent/src/tools/crew.ts` defines them against a `CrewPort`; `apps/web/src/lib/pilot-server.ts` implements the port.
- The port runs inside the agent task with the owner's server-signed identity (the same `asOwner` path autopilot uses), bound to the Pilot's own thread ID from the server-built payload. Owner tokens carry the organization, so a pull request a Pilot opens keeps it. Convex still checks ownership and crew membership on every call, so a prompt-injected thread ID cannot reach outside the crew.
- `crew_start` and `crew_message` start a normal turn through `startThreadAgentTurn`. `crew_open_pr` runs the phased git workflow (ADR 0005) and takes the Git lease only if the thread is idle (`requireIdle`), in the same mutation that turn creation checks, so a turn and a commit cannot overlap. A crew machine is usually asleep by the time its Pilot ships it, so the tool wakes it and keeps it awake until the workflow ends. Nothing merges from a tool.
- Only the task transport gets crew tools. The legacy Session transport does not.

### 3. Reports are state, the wake is a hint
- When a crew thread's run ends, `endRun` stamps `crewReportAt` on it, once per run, including a run that failed before it started.
- The worker that ran the turn triggers the `autopr-pilot` task from its own payload, which says whether the thread is a Pilot or in a crew. Convex returns exactly what it did before this feature, so the web app, Convex, and the Trigger worker can deploy in any order. The payload is read after `createTurn` reserves the thread, and a thread with a reserved or active turn cannot join a crew, so it stays true for the whole run. When the web server settles a run that died without finishing, it triggers the same task.
- The task is debounced and serialized per Pilot. It reads the pending reports and starts one Pilot turn with a single "Crew report" message (text for the model, structured rows for the UI). The message names each report and its timestamp, and `createTurn` clears exactly those reports in the mutation that creates the turn: a report is delivered once, and one that arrives later survives. Each report quotes the reply of the turn it is about, found by that timestamp, even if the thread has started another turn.
- A busy Pilot is skipped when the turn start reports `AGENT_RUN_ACTIVE`; that same path reconciles a run that died without finishing. The Pilot's own turn end triggers the task again, so nothing polls. A lost trigger delays a report until the next wake; it never loses it.
- A wake that cannot start for any other reason (model disconnected, machine not ready, Trigger.dev unavailable) puts its reports back if the turn had already taken them (refunding the turn it counted), and runs again after two minutes, at most twice (`MAX_PILOT_WAKE_RETRIES`). After that, or if the retry itself cannot be scheduled, it is recorded as a run issue on the Pilot, so it shows as failed instead of looking idle, and the reports wait for the next wake. A turn whose task launched is never treated as failed: `startThreadAgentTurn` only logs when the follow-up "run started" write fails, because the worker records the start itself.
- `messages.createTurn` is the gate: a crew-report turn is refused (`PILOT_WAKE_STALE`) for a thread that is no longer a Pilot, is archived, or has used `MAX_PILOT_AUTOMATIC_TURNS` (30) turns without a user message, and it counts the turn in the same mutation. A message from the user resets the count and unarchives. Crew reports, Pilot messages, and autopilot wakes never reset each other's budgets.
- A crew holds at most `MAX_CREW_THREADS` (12) active threads, enforced where a thread starts, joins, or is reactivated by a Pilot message. Both limits guard the user's model subscription and machine spend.

### 4. The Pilot's Drive is a third scope
- Drive `pilot:<threadId>` is mounted as the `pilot` scope for the Pilot and its crew only (`drive.agentGrantInternal`). It counts toward the owner's Drive quota. A thread that leaves the crew loses the local folder at its next mount.
- The Pilot reads `AGENTS.md` from it; crew threads read `CREW.md` instead. `NOTES.md` holds the plan, `skills/` holds shared procedures, and crew output goes under `reports/`, `renders/`, `handoffs/`.
- The Drive saves when a turn ends, so `crew_start` and `crew_message` save the Pilot's Drive first: a rule written to `CREW.md` in the same turn reaches the thread it was written for. If that save fails, the tool result tells the Pilot.
- `DIGEST.md` is the digest. The web app renders it in the Digest tab and lists the first five items under its "Needs you" heading in the Overview (`digestNeedsYou`). Whenever the file changes, Convex recounts those items into `pilot.needsYou`, which the sidebar shows without reading the file. A recount applies only if the digest is still the version it read. The digest is the agent's own file, so its layout can change by telling the Pilot.

## Consequences

- Pilots need no new runtime: a Pilot turn is an ordinary turn with more tools and a different role prompt.
- Not built: Slack routing, organization sharing, schedules and automations, and a public API.
