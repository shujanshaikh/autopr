import "@tanstack/react-start/server-only";

import { createSemanticFeatureBranch, DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { DEFAULT_CODEX_REASONING_EFFORT } from "@autopr/backend/convex/lib/codexModels";
import { Effect, Option, Schema, SchemaTransformation } from "effect";

import { createAuthenticatedCodexResponsesModel } from "#/lib/codex-auth-server";
import { generateCodexText } from "#/lib/generate-codex-text";

const MAX_PROMPT_PATCH_CHARS = 40_000;

function limitPromptSection(value: string, maximum = MAX_PROMPT_PATCH_CHARS) {
  const trimmed = value.trim();
  return trimmed.length <= maximum
    ? trimmed
    : `${trimmed.slice(0, maximum)}\n\n[Content truncated.]`;
}

function firstMeaningfulLine(value: string) {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
}

function stripWrappingQuotes(value: string) {
  return value.trim().replace(/^["'`]+|["'`]+$/g, "").trim();
}

/** Codex answered with text that is not the JSON object it was asked for. */
export class InvalidGeneratedMetadata extends Schema.TaggedError<InvalidGeneratedMetadata>()("InvalidGeneratedMetadata", {}) {
  override get message() {
    return "Codex returned invalid generated metadata.";
  }
}

/** Decodes the JSON object in a Codex answer, which may be fenced or wrapped in prose. */
export const parseGeneratedMetadata = <S extends Schema.ConstraintDecoder<unknown>>(value: string, schema: S) => {
  const withoutFence = value
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const objectStart = withoutFence.indexOf("{");
  const objectEnd = withoutFence.lastIndexOf("}");
  const candidates = [
    withoutFence,
    ...(objectStart >= 0 && objectEnd > objectStart
      ? [withoutFence.slice(objectStart, objectEnd + 1)]
      : []),
  ];
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(schema));
  return Effect.fromOption(Option.firstSomeOf(candidates.map((candidate) => decode(candidate)))).pipe(
    Effect.mapError(() => new InvalidGeneratedMetadata()),
  );
};

const NonEmptyTrimmed = Schema.String.pipe(
  Schema.decodeTo(Schema.Trimmed.check(Schema.isNonEmpty()), SchemaTransformation.trim()),
);

export function normalizeGeneratedThreadTitle(value: string, fallbackMessage: string) {
  const fallback = firstMeaningfulLine(fallbackMessage)
    .replace(/^(please\s+)?(can you\s+|could you\s+|i want (you )?to\s+|help me\s+)/i, "")
    .replace(/[.!?,;:]+$/g, "")
    .trim()
    .split(/\s+/)
    .slice(0, 8)
    .join(" ");
  const title = stripWrappingQuotes(firstMeaningfulLine(value))
    .replace(/^(title|thread)\s*:\s*/i, "")
    .replace(/[.!?,;:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  return (title || fallback || DEFAULT_THREAD_TITLE).slice(0, 50).trim();
}

export function normalizeGeneratedCommitMessage(value: string) {
  const message = stripWrappingQuotes(firstMeaningfulLine(value))
    .replace(/^(subject|commit(?: message)?)\s*:\s*/i, "")
    .replace(/\s+/g, " ")
    .replace(/\.$/, "")
    .slice(0, 180)
    .trim();

  return message || "Update project changes";
}

function fallbackPrTitle(commitSummary: string, headBranch: string) {
  const commitSubject = commitSummary
    .split(/\r?\n/)
    .map((line) => line.replace(/^[*\-\s]+/, "").replace(/^[0-9a-f]{7,40}\s+/i, "").trim())
    .find(Boolean);
  const branchSubject = headBranch
    .replace(/^refs\/heads\//, "")
    .replace(/^[^/]+\//, "")
    .replace(/[-_]+/g, " ")
    .trim();

  return normalizeGeneratedCommitMessage(commitSubject || branchSubject || "Update project changes").slice(0, 180);
}

function summaryBullets(commitSummary: string, diffSummary: string) {
  const commits = commitSummary
    .split(/\r?\n/)
    .map((line) => line.replace(/^[0-9a-f]{7,40}\s+/i, "").trim())
    .filter(Boolean)
    .slice(0, 3);

  if (commits.length > 0) return commits.map((commit) => `- ${commit}`).join("\n");

  const files = diffSummary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/files? changed/i.test(line))
    .slice(0, 3);
  return files.length > 0
    ? files.map((file) => `- Update ${file}`).join("\n")
    : "- Update project changes";
}

export function createPullRequestFallback(options: {
  commitSummary: string;
  diffSummary: string;
  headBranch: string;
  template?: string;
}) {
  const summary = summaryBullets(options.commitSummary, options.diffSummary);
  const template = options.template?.trim();
  return {
    title: fallbackPrTitle(options.commitSummary, options.headBranch),
    body: template
      ? `${template}\n\n## Auto-generated summary\n${summary}`.slice(0, 5_000).trim()
      : [
          "## Summary",
          summary,
          "",
          "## Testing",
          "- Not run (not provided)",
        ].join("\n"),
  };
}

function promptCacheKey(kind: string, projectId: string, threadId: string) {
  const stableSegment = `${projectId}-${threadId}`.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 100);
  return `autopr-${kind}-${stableSegment}`;
}

const metadataModel = (request: Request, disconnectedMessage: string) =>
  createAuthenticatedCodexResponsesModel({
    request,
    reasoningEffort: DEFAULT_CODEX_REASONING_EFFORT,
    disconnectedMessage,
  });

const sharedGenerationOptions = {
  maxRetries: 1,
  timeout: { totalMs: 60_000, chunkMs: 30_000 },
} as const;

const openaiOptions = (kind: string, projectId: string, threadId: string) => ({
  openai: {
    store: false,
    promptCacheKey: promptCacheKey(kind, projectId, threadId),
    reasoningEffort: DEFAULT_CODEX_REASONING_EFFORT,
  },
});

interface MetadataContext {
  /** The signed-in user's request; its cookies select the Codex session. */
  request: Request;
  projectId: string;
  threadId: string;
}

/** A short title for a new thread from its first message. Fails when Codex is unavailable or answers badly. */
export const generateThreadTitle = Effect.fn("generateThreadTitle")(function* (options: MetadataContext & { message: string }) {
  const model = yield* metadataModel(options.request, "Connect Codex before generating a thread title.");
  const text = yield* generateCodexText({
    model,
    prompt: [
      "You write concise thread titles for coding conversations.",
      "Return a JSON object with key: title.",
      "Rules:",
      "- Summarize the user's request rather than repeating it verbatim.",
      "- Keep it short and specific (3-8 words).",
      "- Avoid quotes, filler, prefixes, and trailing punctuation.",
      "",
      "User message:",
      limitPromptSection(options.message, 8_000),
    ].join("\n"),
    maxOutputTokens: 80,
    ...sharedGenerationOptions,
    providerOptions: openaiOptions("thread-title", options.projectId, options.threadId),
  });
  const generated = yield* parseGeneratedMetadata(text, Schema.Struct({ title: NonEmptyTrimmed }));
  return normalizeGeneratedThreadTitle(generated.title, options.message);
});

/** A feature branch name for the requested work, or one derived from the message when Codex is unavailable. */
export const generateBranchName = Effect.fn("generateBranchName")(function* (options: MetadataContext & { message: string }) {
  const model = yield* metadataModel(options.request, "Connect Codex before generating a branch name.");
  const text = yield* generateCodexText({
    model,
    prompt: [
      "You generate concise Git branch names.",
      "Return a JSON object with key: branch.",
      "Rules:",
      "- Describe the requested work in 2-6 short, specific words.",
      "- Use plain words without an issue prefix, namespace, random identifier, or punctuation-heavy text.",
      "",
      "Requested work:",
      limitPromptSection(options.message, 8_000),
    ].join("\n"),
    maxOutputTokens: 64,
    ...sharedGenerationOptions,
    providerOptions: openaiOptions("branch", options.projectId, options.threadId),
  });
  const generated = yield* parseGeneratedMetadata(text, Schema.Struct({ branch: Schema.String }));
  return createSemanticFeatureBranch(generated.branch);
}, (effect, options) => Effect.catch(effect, () => Effect.succeed(createSemanticFeatureBranch(options.message))));

type CommitPromptInput = MetadataContext & {
  branch: string;
  status: string;
  diff: string;
};

const generateCommitText = Effect.fnUntraced(function* (options: CommitPromptInput, includeBranch: boolean) {
  const model = yield* metadataModel(options.request, "Connect Codex before generating Git metadata.");
  return yield* generateCodexText({
    model,
    prompt: [
      "You write concise Git metadata for repository changes.",
      includeBranch
        ? "Return a JSON object with keys: subject, branch."
        : "Return a JSON object with key: subject.",
      "Rules:",
      "- subject must be imperative, concise, at most 72 characters, and have no trailing period",
      ...(includeBranch
        ? [
            "- branch must describe the primary change in 2-6 plain words",
            "- branch must not include refs/heads, a namespace, an issue number, or a random identifier",
          ]
        : []),
      "",
      `Current branch: ${options.branch}`,
      "",
      "Git status:",
      limitPromptSection(options.status, 6_000),
      "",
      "Staged changes:",
      limitPromptSection(options.diff),
    ].join("\n"),
    maxOutputTokens: 120,
    ...sharedGenerationOptions,
    providerOptions: openaiOptions("commit", options.projectId, options.threadId),
  });
});

/** A commit subject for the staged changes, or a generic one when Codex is unavailable. */
export const generateCommitMessage = Effect.fn("generateCommitMessage")(function* (options: CommitPromptInput) {
  const text = yield* generateCommitText(options, false);
  const generated = yield* parseGeneratedMetadata(text, Schema.Struct({ subject: Schema.String }));
  return normalizeGeneratedCommitMessage(generated.subject);
}, Effect.catch(() => Effect.succeed(normalizeGeneratedCommitMessage("Update project changes"))));

/** A commit subject plus a feature branch name, falling back to `fallbackTitle`. */
export const generateCommitAndBranchName = Effect.fn("generateCommitAndBranchName")(function* (
  options: CommitPromptInput & { fallbackTitle: string },
) {
  const text = yield* generateCommitText(options, true);
  const generated = yield* parseGeneratedMetadata(text, Schema.Struct({ subject: Schema.String, branch: Schema.String }));
  const commitMessage = normalizeGeneratedCommitMessage(generated.subject);
  return { commitMessage, branchName: createSemanticFeatureBranch(generated.branch || commitMessage) };
}, (effect, options) => Effect.catch(effect, () => {
  const commitMessage = normalizeGeneratedCommitMessage(options.fallbackTitle || "Update project changes");
  return Effect.succeed({ commitMessage, branchName: createSemanticFeatureBranch(options.fallbackTitle || commitMessage) });
}));

/** A pull request title and body from the branch's changes, or a summary of its commits when Codex is unavailable. */
export const generatePullRequestContent = Effect.fn("generatePullRequestContent")(function* (options: MetadataContext & {
  baseBranch: string;
  headBranch: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
  template?: string;
}) {
  const fallback = createPullRequestFallback(options);
  const model = yield* metadataModel(options.request, "Connect Codex before generating pull request details.");
  const template = options.template?.trim();
  const text = yield* generateCodexText({
    model,
    prompt: [
      "You write source-control pull request content from the actual repository changes.",
      "Return a JSON object with keys: title, body.",
      "Rules:",
      "- title must be concise, specific, and at most 72 characters",
      ...(template
        ? [
            "- body must follow the repository pull request template",
            "- fill relevant sections and remove HTML comments",
          ]
        : [
            "- body must use the headings '## Summary' and '## Testing'",
            "- use short bullets under Summary",
            "- list concrete checks under Testing, or use 'Not run (not provided)'",
          ]),
      ...(template ? ["", "Repository pull request template:", limitPromptSection(options.template ?? "", 8_000)] : []),
      "",
      `Base branch: ${options.baseBranch}`,
      `Head branch: ${options.headBranch}`,
      "",
      "Commits:",
      limitPromptSection(options.commitSummary, 12_000),
      "",
      "Diff stat:",
      limitPromptSection(options.diffSummary, 12_000),
      "",
      "Diff patch:",
      limitPromptSection(options.diffPatch),
    ].join("\n"),
    maxOutputTokens: 1_200,
    ...sharedGenerationOptions,
    providerOptions: openaiOptions("pull-request", options.projectId, options.threadId),
  });
  const generated = yield* parseGeneratedMetadata(text, Schema.Struct({ title: Schema.String, body: Schema.String }));
  const title = stripWrappingQuotes(firstMeaningfulLine(generated.title)).slice(0, 180).trim();
  const body = generated.body.trim().slice(0, 5_000);
  return {
    title: title || fallback.title,
    body: body || fallback.body,
  };
}, (effect, options) => Effect.catch(effect, () => Effect.succeed(createPullRequestFallback(options))));
