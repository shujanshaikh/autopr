import { MAX_SUBAGENT_DEPTH, MAX_SUBAGENTS_PER_THREAD, type SubagentPlacement } from "@autopr/shared/subagent";
import { Effect, Schema } from "effect";

import { TrimmedText } from "./internal/schema";
import { agentTool, type AgentTool } from "./tool";

export class SubagentError extends Schema.TaggedError<SubagentError>()("SubagentError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const Ref = TrimmedText(1, 40, "The subagent's number as subagent_list shows it, such as 2 or 1.3.");

const DraftInput = Schema.Struct({
  title: TrimmedText(1, 120, "A short title naming the piece of work."),
  prompt: TrimmedText(
    1,
    50_000,
    "The full prompt the subagent runs with. It starts from this prompt alone, without this conversation, so include the goal, the context and files it needs, the scope, how to verify, and what to report back.",
  ),
  model: Schema.optional(Schema.String.annotate({
    description: "Run this subagent on another model instead of yours: an ID from subagent_models. Set it only when the user or your rules ask for another model.",
  })),
  subagent: Schema.optional(Ref.annotate({ description: "Revise this draft instead of creating a new one." })),
});

const StartInput = Schema.Struct({
  subagent: Ref,
  placement: Schema.Literals(["shared", "fresh"]).annotate({
    description: "shared: run on your machine and see your working tree as it is now, uncommitted changes included, without editing it; for exploring, auditing and summarizing. fresh: boot its own machine with a clean checkout on a new branch; for any subagent that changes code.",
  }),
  stackOn: Schema.optional(Ref.annotate({
    description: "fresh only: start from this subagent's pushed branch instead of the base branch, so its pull request stacks on that one.",
  })),
});

const MessageInput = Schema.Struct({
  subagent: Ref,
  message: TrimmedText(1, 50_000, "Feedback, an answer to its question, or the next step. It keeps its own history; do not repeat it."),
});

const ReadInput = Schema.Struct({
  subagent: Ref,
  messages: Schema.Finite.annotate({ description: "How many of its latest messages to read (1-20, default 6)." })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(6))),
});

const RefInput = Schema.Struct({ subagent: Ref });

const DiffInput = Schema.Struct({
  subagent: Ref,
  path: Schema.optional(TrimmedText(1, 1_000, "Show only this file or folder, relative to the repository.")),
});

const ListInput = Schema.Struct({});

const OpenPullRequestInput = Schema.Struct({
  subagent: Ref,
  draft: Schema.Boolean.annotate({ description: "Open the pull request as a draft." })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});

export type SubagentDraftInput = typeof DraftInput.Type;
export type SubagentStartInput = typeof StartInput.Type;
export type SubagentMessageInput = typeof MessageInput.Type;
export type SubagentReadInput = typeof ReadInput.Type;
export type SubagentRefInput = typeof RefInput.Type;
export type SubagentDiffInput = typeof DiffInput.Type;
export type SubagentListInput = typeof ListInput.Type;
export type SubagentOpenPullRequestInput = typeof OpenPullRequestInput.Type;

type SubagentAction<Input> = (input: Input) => Effect.Effect<string, SubagentError>;

export interface SubagentPort {
  readonly draft: SubagentAction<SubagentDraftInput>;
  readonly start: SubagentAction<SubagentStartInput>;
  readonly message: SubagentAction<SubagentMessageInput>;
  readonly read: SubagentAction<SubagentReadInput>;
  readonly list: SubagentAction<SubagentListInput>;
  readonly models: SubagentAction<SubagentListInput>;
  readonly stop: SubagentAction<SubagentRefInput>;
  readonly diff: SubagentAction<SubagentDiffInput>;
  readonly openPullRequest: SubagentAction<SubagentOpenPullRequestInput>;
}

export function subagentTools(port: SubagentPort): AgentTool[] {
  return [
    agentTool(
      "subagent_draft",
      "Draft a subagent: a full child agent with its own conversation and tools that works in parallel with you. A draft is a title and the full prompt it will run with, and it does nothing until you start it, so you can lay out a plan and launch the pieces in order. Pass subagent to revise a draft.",
      DraftInput,
      port.draft,
    ),
    agentTool(
      "subagent_start",
      "Start a drafted subagent on a placement you choose. It runs on its own; you do not wait for it. Its final summary arrives as a message and wakes you when it finishes, fails, or stops to ask you something.",
      StartInput,
      port.start,
    ),
    agentTool(
      "subagent_message",
      "Send a message to a started subagent that is at rest: feedback for a revision, an answer to its question, or the next step. A working subagent cannot take a message; wait for its report or stop it.",
      MessageInput,
      port.message,
    ),
    agentTool("subagent_read", "Read a subagent's status and latest messages, including its progress while it works.", ReadInput, port.read),
    agentTool("subagent_list", "List your subagents with their status, placement, branch, and pull request.", ListInput, port.list),
    agentTool(
      "subagent_models",
      "List the models a subagent can run on: the ones the user has connected in Settings → Models, with their IDs. Call it before you pass model to subagent_draft.",
      ListInput,
      port.models,
    ),
    agentTool("subagent_stop", "Stop a working subagent. It stays idle with its history until you message it again.", RefInput, port.stop),
    agentTool(
      "subagent_diff",
      "Show the changes on a fresh-machine subagent's branch against its base, uncommitted work included, so you can review them before you ship. Lock files appear only in the file list unless you ask for their path.",
      DiffInput,
      port.diff,
    ),
    agentTool(
      "subagent_open_pr",
      "Commit a fresh-machine subagent's changes, push its branch, and open its pull request. Pushes new commits when the pull request already exists.",
      OpenPullRequestInput,
      port.openPullRequest,
    ),
  ];
}

export const SUBAGENT_TOOL_GUIDELINES = [
  "Use subagents for pieces of work that can run in parallel or would flood your context. Do small lookups yourself.",
  "A subagent starts from its prompt alone. It has not seen this conversation, earlier corrections, or the files you explored, so its prompt must carry everything it needs.",
  "Pick the placement every time: shared for read-only exploring, auditing and summarizing on your machine; fresh for anything that writes code, so each writer has its own tree, branch and pull request.",
  "Parallel subagents must touch disjoint parts of the codebase, and each ships its own pull request. When one piece builds on another, stack: ship the first with subagent_open_pr, then start the next with stackOn. When in doubt, stack.",
  "A subagent runs on your model unless you pass model. When the user asks for another model, such as a second opinion from a different one, call subagent_models and pass an ID from it. If the model they asked for is not connected, tell them; never substitute another.",
  `You can have at most ${MAX_SUBAGENTS_PER_THREAD} subagents, and subagents nest at most ${MAX_SUBAGENT_DEPTH} levels deep.`,
  "After you start subagents, keep working or end your turn. Never poll or sleep: each report arrives as a message and wakes you. Review a subagent's diff before you ship its work, and patch small problems by messaging it.",
];

export function subagentInstructions(options: { path: string; placement: SubagentPlacement; canSpawn: boolean }) {
  return [
    `You are Subagent ${options.path}, a child agent started by another agent, your parent, to do one piece of a larger task. Your first message is the prompt your parent wrote. Later messages come from your parent or from the user; both carry the user's authority for this work.`,
    options.placement === "shared"
      ? "You run on your parent's machine and see its working tree as it is, uncommitted changes included. Do not create, edit, move or delete files, change Git state, or install anything; use bash only for commands that inspect."
      : "You run on your own machine with a clean checkout on your own branch. Make the change in your working tree and leave it uncommitted unless your prompt says otherwise: your parent reviews your diff and opens the pull request.",
    "Your parent reads your final message of each turn, not your tool calls. End every turn with a short report: what you did, how you verified it, and anything that blocks you.",
    "If you need a decision, access, or credentials that you do not have, end your turn with the question. Your parent answers it or asks the user.",
    options.canSpawn ? undefined : "You are as deep as subagents nest, so you cannot start subagents of your own.",
  ].filter(Boolean).join("\n");
}
