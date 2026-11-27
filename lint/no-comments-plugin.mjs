import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { definePlugin, defineRule } from "vite-plus/lint/plugins";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(PLUGIN_DIR, "..");
const RATCHET_PATH = path.join(PLUGIN_DIR, "comment-ratchet.json");

const LINE_DIRECTIVE_RE =
  /^\s*(?:@ts-(?:expect-error|ignore|nocheck|check)\b|@vitest-environment\b|@jsx\w*\b|@vite-ignore\b|oxlint-(?:disable|enable)(?:-[a-z-]+)?\b|eslint-(?:disable|enable)(?:-[a-z-]+)?\b|biome-ignore\b|prettier-ignore\b|oxfmt-ignore\b|(?:istanbul|c8|v8)\s+ignore\b)/;

const TRIPLE_SLASH_RE = /^\/\s*<reference\b/;

const BLOCK_DIRECTIVE_RE =
  /^\s*(?:@ts-(?:expect-error|ignore|nocheck|check)\b|@vitest-environment\b|@jsx\w*\b|@vite-ignore\b|@__PURE__\b|@__NO_SIDE_EFFECTS__\b|oxlint-(?:disable|enable)(?:-[a-z-]+)?\b|eslint-(?:disable|enable)(?:-[a-z-]+)?\b|biome-ignore\b|prettier-ignore\b|oxfmt-ignore\b|(?:istanbul|c8|v8)\s+ignore\b|webpack[A-Z]\w*)/;

const GENERATED_PATH_RE = /(?:^|\/)(?:convex\/_generated\/|routeTree\.gen\.ts$)/;

export function isDirectiveComment(comment) {
  if (comment.type === "Shebang") {
    return true;
  }
  if (comment.type === "Line") {
    return TRIPLE_SLASH_RE.test(comment.value) || LINE_DIRECTIVE_RE.test(comment.value);
  }
  if (comment.type === "Block") {
    return BLOCK_DIRECTIVE_RE.test(comment.value);
  }
  return false;
}

function loadRatchet() {
  if (!fs.existsSync(RATCHET_PATH)) {
    return {};
  }
  const raw = JSON.parse(fs.readFileSync(RATCHET_PATH, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return raw;
}

function toRepoRelativePath(filename) {
  const abs = path.isAbsolute(filename) ? filename : path.resolve(REPO_ROOT, filename);
  return path.relative(REPO_ROOT, abs).split(path.sep).join("/");
}

const MEASURE_MODE = process.env.AUTOPR_COMMENT_RATCHET_MEASURE === "1";
const ratchet = MEASURE_MODE ? {} : loadRatchet();

const noCommentsRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Ban prose and JSDoc comments using a per-file ratchet baseline.",
    },
    schema: [],
  },
  create(context) {
    const relPath = toRepoRelativePath(context.filename);
    if (GENERATED_PATH_RE.test(relPath)) {
      return {};
    }

    const allowed = typeof ratchet[relPath] === "number" ? ratchet[relPath] : 0;

    return {
      Program(node) {
        const bannedComments = context.sourceCode
          .getAllComments()
          .filter((comment) => !isDirectiveComment(comment));

        if (bannedComments.length > allowed) {
          const excess = allowed === 0 ? bannedComments : bannedComments.slice(allowed);
          for (const comment of excess) {
            const message =
              allowed === 0
                ? "Comments are banned. Delete tautologies/stale comments, file an issue for excuses, or move decision records to docs/adr/."
                : `Comment count (${bannedComments.length}) exceeds ratchet cap (${allowed}) in lint/comment-ratchet.json. Remove comments rather than adding new ones.`;
            context.report({
              loc: comment.loc,
              message,
            });
          }
          return;
        }

        if (bannedComments.length < allowed) {
          context.report({
            node,
            message: `Comment count dropped below ratchet cap (${bannedComments.length} < ${allowed}). Run \`pnpm run ratchet:comments\` to lower lint/comment-ratchet.json.`,
          });
        }
      },
    };
  },
});

const plugin = definePlugin({
  meta: { name: "autopr" },
  rules: {
    "no-comments": noCommentsRule,
  },
});

export { plugin as default, noCommentsRule };
