import type { GrammarState, HighlighterCore, ThemedToken, TokensResult } from "shiki/core";

const THEMES = {
  dark: "github-dark",
  light: "github-light",
} as const;

const MAX_REMEMBERED_BLOCKS = 500;
const MAX_REMEMBERED_CHARACTERS = 500_000;

interface TokenizedBlock {
  code: string;
  lang: string;
  result: TokensResult;
  settledLength: number;
  settledLines: ThemedToken[][];
  settledState: GrammarState | undefined;
}

const rememberedBlocks = new Set<TokenizedBlock>();

function continuesBlock(block: TokenizedBlock, code: string) {
  return code.startsWith(block.settledLength > 0 ? block.code.slice(0, block.settledLength) : block.code);
}

function findBlock(code: string, lang: string) {
  let longest: TokenizedBlock | undefined;
  for (const block of rememberedBlocks) {
    if (block.lang !== lang) continue;
    if (block.code === code) return block;
    if ((!longest || block.settledLength > longest.settledLength) && continuesBlock(block, code)) {
      longest = block;
    }
  }
  return longest;
}

function copyWithoutParentString(text: string) {
  return ` ${text}`.slice(1);
}

function tokenizeRange(
  highlighter: HighlighterCore,
  { code, end, grammarState, lang, start }: {
    code: string;
    end: number;
    grammarState: GrammarState | undefined;
    lang: string;
    start: number;
  }
) {
  const result = highlighter.codeToTokens(copyWithoutParentString(code.slice(start, end)), {
    grammarState,
    lang,
    themes: THEMES,
  });
  for (const line of result.tokens) {
    for (const token of line) token.offset += start;
  }
  return result;
}

function tokenizeBlock(
  highlighter: HighlighterCore,
  code: string,
  lang: string,
  previous: TokenizedBlock | undefined
): TokenizedBlock {
  const start = previous?.settledLength ?? 0;
  const settledLength = Math.max(start, code.lastIndexOf("\n", code.lastIndexOf("\n") - 1) + 1);
  let settledLines = previous?.settledLines ?? [];
  let settledState = previous?.settledState;

  if (settledLength > start) {
    const settled = tokenizeRange(highlighter, { code, end: settledLength, grammarState: settledState, lang, start });
    settledLines = [...settledLines, ...settled.tokens.slice(0, -1)];
    settledState = settled.grammarState;
  }

  const unsettled = tokenizeRange(highlighter, {
    code,
    end: code.length,
    grammarState: settledState,
    lang,
    start: settledLength,
  });
  return {
    code,
    lang,
    result: { ...unsettled, tokens: [...settledLines, ...unsettled.tokens] },
    settledLength,
    settledLines,
    settledState,
  };
}

function forgetOldestBlocks() {
  let characters = 0;
  for (const block of rememberedBlocks) characters += block.code.length;
  for (const block of rememberedBlocks) {
    const withinLimits = rememberedBlocks.size <= MAX_REMEMBERED_BLOCKS && characters <= MAX_REMEMBERED_CHARACTERS;
    if (withinLimits || rememberedBlocks.size === 1) return;
    rememberedBlocks.delete(block);
    characters -= block.code.length;
  }
}

export function tokenizeStreamedCode(highlighter: HighlighterCore, code: string, lang: string): TokensResult {
  const known = findBlock(code, lang);
  const block = known?.code === code ? known : tokenizeBlock(highlighter, code, lang, known);
  if (known) rememberedBlocks.delete(known);
  rememberedBlocks.add(block);
  forgetOldestBlocks();
  return block.result;
}

export function forgetTokenizedBlocks() {
  rememberedBlocks.clear();
}
