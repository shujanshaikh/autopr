# ADR 0010: Pilots and Crews

**Status:** Accepted

## Decisions

- Pilots follow the model Capy calls Captains (https://docs.capy.ai/captains): one long-lived thread that starts crew threads, reads their results, and tells the user only what needs them. Subagents ([ADR 0012](0012-subagents.md)) belong to one parent thread and report only to it, so they cannot hold the role.
- A crew thread starts from the project's base branch; stacking on another crew thread's branch is not built, because GitHub deletes a merged branch and a thread's base branch is fixed. The Pilot runs dependent work in sequence instead.
- A Pilot's checkout is a reading copy. The agent task, not the request that starts the turn, fetches the base branch and tells the Pilot what its checkout lacks, so a refused turn never fetches. The fetch never moves the working tree, which a side thread may be using, and a failed fetch never stops the turn (`pilotBaseNote`, `apps/web/src/lib/pilot-server.ts`).
- Crew reports are state on the thread (`crewReportAt`) and the wake is only a hint, so nothing polls and a lost trigger delays a report without losing it.
- Crew tools (`packages/agent/src/crew.ts`) run in the Pilot's own turn as its owner, and Convex checks crew membership on every call, so a prompt-injected thread ID cannot reach outside the crew.
- `crew_start` and `crew_message` save the Pilot's Drive first, so the crew thread reads the Pilot's latest rules. When that save fails they tell the Pilot to put the rule in the message.
- The crew cap (`MAX_CREW_THREADS`) and the automatic-turn budget (`MAX_PILOT_AUTOMATIC_TURNS`) both guard the user's model and machine spend.
- A working thread cannot join a crew, because a turn that mounted one Pilot's Drive would save those files into another's.
- Not built: Slack routing, organization sharing, schedules and automations, and a public API.
