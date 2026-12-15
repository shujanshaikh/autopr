import { Effect, Schema } from "effect";

import { TrimmedText } from "./internal/schema";
import { agentTool, type AgentTool } from "./tool";

export class CrewError extends Schema.TaggedError<CrewError>()("CrewError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const ThreadId = TrimmedText(1, 200, "The crew thread's ID, exactly as crew_list or a crew report shows it.");

const ListInput = Schema.Struct({
  show: Schema.Literals(["crew", "archived", "project"]).annotate({
    description: "crew (default): your active threads. archived: your finished ones. project: the project's threads outside your crew, to find one the user asked you to take in.",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("crew" as const))),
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
  message: TrimmedText(1, 50_000, "Feedback, an answer, or the next step. The thread keeps its own history; do not repeat it."),
  interrupt: Schema.Boolean.annotate({
    description: "Stop the turn a working thread is in and send this now, to correct one that is going the wrong way. Its changes so far stay. Default false: a working thread refuses the message.",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});

const ReadInput = Schema.Struct({
  threadId: ThreadId,
  messages: Schema.Finite.annotate({ description: "How many of the latest messages to read (1-20, default 6). With several, each reply is cut to its closing text; read 1 to get the whole message." })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(6))),
});

const DiffInput = Schema.Struct({
  threadId: ThreadId,
  path: Schema.optional(TrimmedText(1, 1_000, "Show only this file or folder, relative to the repository.")),
});

const ThreadInput = Schema.Struct({ threadId: ThreadId });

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
export type CrewDiffInput = typeof DiffInput.Type;
export type CrewThreadInput = typeof ThreadInput.Type;
export type CrewReleaseInput = typeof ReleaseInput.Type;
export type CrewOpenPullRequestInput = typeof OpenPullRequestInput.Type;

type CrewAction<Input> = (input: Input) => Effect.Effect<string, CrewError>;

export interface CrewPort {
  readonly list: CrewAction<CrewListInput>;
  readonly start: CrewAction<CrewStartInput>;
  readonly message: CrewAction<CrewMessageInput>;
  readonly read: CrewAction<CrewReadInput>;
  readonly diff: CrewAction<CrewDiffInput>;
  readonly stop: CrewAction<CrewThreadInput>;
  readonly add: CrewAction<CrewThreadInput>;
  readonly release: CrewAction<CrewReleaseInput>;
  readonly openPullRequest: CrewAction<CrewOpenPullRequestInput>;
}

export function crewTools(port: CrewPort): AgentTool[] {
  return [
    agentTool("crew_list", "List crew threads with their status, branch, pull request, and checks.", ListInput, port.list),
    agentTool(
      "crew_start",
      "Start a crew thread on its own machine and branch. You get a crew report when its turn ends. To start several independent pieces, call this once per piece in the same reply.",
      StartInput,
      port.start,
    ),
    agentTool("crew_message", "Send a crew thread its next message. You get a crew report when that turn ends.", MessageInput, port.message),
    agentTool("crew_read", "Read a crew thread's status and latest messages, including its progress while it works.", ReadInput, port.read),
    agentTool(
      "crew_diff",
      "Show what a crew thread changed against its base branch, uncommitted work included. Lock files appear only in the file list unless you ask for their path.",
      DiffInput,
      port.diff,
    ),
    agentTool(
      "crew_open_pr",
      "Commit a crew thread's changes, push its branch, and open its pull request, or push new commits to the one it has.",
      OpenPullRequestInput,
      port.openPullRequest,
    ),
    agentTool("crew_stop", "Stop a working crew thread. It keeps its changes and history, sends no report, and stays idle until you message it.", ThreadInput, port.stop),
    agentTool("crew_add", "Take an existing thread of the project into your crew.", ThreadInput, port.add),
    agentTool(
      "crew_release",
      "Release a crew thread whose work is done, or archive it inside your crew. It keeps its history and pull request.",
      ReleaseInput,
      port.release,
    ),
  ];
}
