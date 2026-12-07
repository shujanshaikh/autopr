import { Effect, Schema } from "effect";

import { TrimmedText } from "./internal/schema";
import { agentTool, type AgentTool } from "./tool";

export class CrewError extends Schema.TaggedError<CrewError>()("CrewError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const ThreadId = TrimmedText(1, 200, "The crew thread's ID, exactly as crew_list or a crew report shows it.");

const ListInput = Schema.Struct({
  includeProject: Schema.Boolean.annotate({
    description: "Also list the project's threads outside your crew, to find one the user asked you to take in.",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});

const StartInput = Schema.Struct({
  title: TrimmedText(1, 120, "A short title for the thread, naming the piece of work."),
  prompt: TrimmedText(
    1,
    50_000,
    "The thread's first message. It starts with no knowledge of this conversation, so include the goal, relevant context, scope, and what to report back.",
  ),
  model: Schema.optional(Schema.String.annotate({
    description: "A model ID to run this thread on instead of yours. Set it only when the user or your rules name one.",
  })),
});

const MessageInput = Schema.Struct({
  threadId: ThreadId,
  message: TrimmedText(1, 50_000, "The message to send. The thread already has its own history; do not repeat it."),
});

const ReadInput = Schema.Struct({
  threadId: ThreadId,
  messages: Schema.Finite.annotate({ description: "How many of the latest messages to read (1-20, default 6)." })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(6))),
});

const AddInput = Schema.Struct({ threadId: ThreadId });

const ReleaseInput = Schema.Struct({
  threadId: ThreadId,
  archive: Schema.Boolean.annotate({
    description: "true: keep the finished thread in your crew but archive it. false (default): return it to the user's thread list.",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});

const OpenPullRequestInput = Schema.Struct({
  threadId: ThreadId,
  draft: Schema.Boolean.annotate({ description: "Open the pull request as a draft." })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});

export type CrewListInput = typeof ListInput.Type;
export type CrewStartInput = typeof StartInput.Type;
export type CrewMessageInput = typeof MessageInput.Type;
export type CrewReadInput = typeof ReadInput.Type;
export type CrewAddInput = typeof AddInput.Type;
export type CrewReleaseInput = typeof ReleaseInput.Type;
export type CrewOpenPullRequestInput = typeof OpenPullRequestInput.Type;

type CrewAction<Input> = (input: Input) => Effect.Effect<string, CrewError>;

export interface CrewPort {
  readonly list: CrewAction<CrewListInput>;
  readonly start: CrewAction<CrewStartInput>;
  readonly message: CrewAction<CrewMessageInput>;
  readonly read: CrewAction<CrewReadInput>;
  readonly add: CrewAction<CrewAddInput>;
  readonly release: CrewAction<CrewReleaseInput>;
  readonly openPullRequest: CrewAction<CrewOpenPullRequestInput>;
}

export function crewTools(port: CrewPort): AgentTool[] {
  return [
    agentTool("crew_list", "List your crew threads with their status, branch, pull request, and checks.", ListInput, port.list),
    agentTool(
      "crew_start",
      "Start a new crew thread on its own machine and branch with a first message. It works on its own; you get a crew report when it finishes a turn.",
      StartInput,
      port.start,
    ),
    agentTool(
      "crew_message",
      "Send a follow-up message to an idle crew thread: feedback, an answer, or the next step. A working thread cannot take a message; wait for its report.",
      MessageInput,
      port.message,
    ),
    agentTool("crew_read", "Read a crew thread's status and its latest messages.", ReadInput, port.read),
    agentTool("crew_add", "Take an existing thread from your project into your crew.", AddInput, port.add),
    agentTool(
      "crew_release",
      "Release a crew thread whose work is done, or archive it inside your crew. The thread keeps its history and pull request.",
      ReleaseInput,
      port.release,
    ),
    agentTool(
      "crew_open_pr",
      "Commit a crew thread's changes, push its branch, and open its pull request. Pushes new commits when the pull request already exists.",
      OpenPullRequestInput,
      port.openPullRequest,
    ),
  ];
}
