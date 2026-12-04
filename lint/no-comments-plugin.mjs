import path from "node:path";
import { fileURLToPath } from "node:url";
import { definePlugin, defineRule } from "vite-plus/lint/plugins";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(PLUGIN_DIR, "..");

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

const noCommentsRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Ban prose and JSDoc comments.",
    },
    schema: [],
  },
  create(context) {
    const relPath = path.relative(REPO_ROOT, path.resolve(REPO_ROOT, context.filename)).split(path.sep).join("/");
    if (GENERATED_PATH_RE.test(relPath)) {
      return {};
    }

    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (isDirectiveComment(comment)) continue;
          context.report({
            loc: comment.loc,
            message: "Comments are banned. Delete tautologies and stale comments, file an issue for a workaround, or record the decision in docs/adr/.",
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
