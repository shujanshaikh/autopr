import { cn } from "@autopr/ui/lib/utils";
import type { CSSProperties, HTMLAttributes } from "react";
import { memo, useEffect, useMemo, useState } from "react";
import type { BundledLanguage, ThemedToken } from "shiki";

// oxlint-disable-next-line eslint(no-bitwise)
const isItalic = (fontStyle: number | undefined) => fontStyle && fontStyle & 1;
// oxlint-disable-next-line eslint(no-bitwise)
const isBold = (fontStyle: number | undefined) => fontStyle && fontStyle & 2;
const isUnderline = (fontStyle: number | undefined) =>
  // oxlint-disable-next-line eslint(no-bitwise)
  fontStyle && fontStyle & 4;

interface KeyedToken {
  token: ThemedToken;
  key: string;
}
interface KeyedLine {
  tokens: KeyedToken[];
  key: string;
}

type CodeBlockColorPalette = "shiki" | "diff";

const addKeysToTokens = (lines: ThemedToken[][]): KeyedLine[] =>
  lines.map((line, lineIdx) => ({
    key: `line-${lineIdx}`,
    tokens: line.map((token, tokenIdx) => ({
      key: `line-${lineIdx}-${tokenIdx}`,
      token,
    })),
  }));

function diffPaletteColorForToken(token: ThemedToken) {
  const content = token.content.trim();
  const htmlStyle = token.htmlStyle as (CSSProperties & Record<string, string | undefined>) | undefined;
  const lightColor = (htmlStyle?.color ?? token.color ?? "").toLowerCase();
  const darkColor = (htmlStyle?.["--shiki-dark"] ?? "").toLowerCase();

  if (!content) {
    return null;
  }

  if (/^[{}()[\].,;:=<>/+*\-|&!?]+$/.test(content)) {
    return {
      dark: "color-mix(in srgb, var(--muted-foreground) 72%, transparent)",
      light: "color-mix(in srgb, var(--muted-foreground) 82%, transparent)",
    };
  }

  if (
    lightColor === "#032f62" ||
    darkColor === "#9ecbff" ||
    /^["'`]/.test(content)
  ) {
    return {
      dark: "color-mix(in srgb, var(--diffs-added-dark, #22c55e) 82%, var(--foreground))",
      light: "color-mix(in srgb, var(--diffs-added-light, #22c55e) 72%, var(--foreground))",
    };
  }

  if (
    lightColor === "#d73a49" ||
    darkColor === "#f97583" ||
    /^(?:class|const|export|function|import|interface|let|return|type|var)$/.test(content)
  ) {
    return {
      dark: "color-mix(in srgb, var(--diffs-deleted-dark, #ff5577) 78%, var(--foreground))",
      light: "color-mix(in srgb, var(--diffs-deleted-light, #ff5577) 70%, var(--foreground))",
    };
  }

  if (
    lightColor === "#005cc5" ||
    lightColor === "#6f42c1" ||
    darkColor === "#79b8ff" ||
    darkColor === "#b392f0"
  ) {
    return {
      dark: "color-mix(in srgb, var(--diffs-modified-dark, #b7a4ff) 80%, var(--foreground))",
      light: "color-mix(in srgb, var(--diffs-modified-light, #6b4eff) 74%, var(--foreground))",
    };
  }

  if (lightColor === "#22863a" || darkColor === "#85e89d") {
    return {
      dark: "color-mix(in srgb, var(--diffs-added-dark, #22c55e) 70%, var(--foreground))",
      light: "color-mix(in srgb, var(--diffs-added-light, #22c55e) 62%, var(--foreground))",
    };
  }

  return {
    dark: "color-mix(in srgb, var(--foreground) 84%, transparent)",
    light: "color-mix(in srgb, var(--foreground) 78%, transparent)",
  };
}

function tokenStyle(
  token: ThemedToken,
  colorPalette: CodeBlockColorPalette
): CSSProperties {
  const style = {
    backgroundColor: token.bgColor,
    color: token.color,
    fontStyle: isItalic(token.fontStyle) ? "italic" : undefined,
    fontWeight: isBold(token.fontStyle) ? "bold" : undefined,
    textDecoration: isUnderline(token.fontStyle) ? "underline" : undefined,
    ...token.htmlStyle,
  } as CSSProperties & Record<string, string | undefined>;

  if (colorPalette === "diff") {
    const paletteColor = diffPaletteColorForToken(token);
    if (paletteColor) {
      style.color = paletteColor.light;
      style["--shiki-dark"] = paletteColor.dark;
    }
  }

  return style;
}

const TokenSpan = ({
  colorPalette,
  token,
}: {
  colorPalette: CodeBlockColorPalette;
  token: ThemedToken;
}) => (
  <span
    className="dark:!text-[var(--shiki-dark)]"
    style={tokenStyle(token, colorPalette)}
  >
    {token.content}
  </span>
);

const LineSpan = ({
  colorPalette,
  keyedLine,
}: {
  colorPalette: CodeBlockColorPalette;
  keyedLine: KeyedLine;
}) => (
  <span className="block">
    {keyedLine.tokens.length === 0
      ? "\n"
      : keyedLine.tokens.map(({ token, key }) => (
          <TokenSpan colorPalette={colorPalette} key={key} token={token} />
        ))}
  </span>
);

type CodeBlockProps = HTMLAttributes<HTMLDivElement> & {
  code: string;
  colorPalette?: CodeBlockColorPalette;
  language: BundledLanguage;
  codeClassName?: string;
  preClassName?: string;
  useShikiBackground?: boolean;
};

interface TokenizedCode {
  tokens: ThemedToken[][];
  style: CSSProperties;
}

type CodeBlockHighlighterModule = typeof import("./code-block-highlighter");

const PLAIN_TEXT_LANGUAGES = new Set(["", "plain", "plaintext", "text", "txt"]);

const PLAIN_TEXT_STYLE = {
  "--shiki-dark": "#e1e4e8",
  "--shiki-dark-bg": "#24292e",
  backgroundColor: "#fff",
  color: "#24292e",
} as CSSProperties;

let highlighterModule: CodeBlockHighlighterModule | null = null;
let highlighterModulePromise: Promise<CodeBlockHighlighterModule> | null = null;

const tokensCache = new Map<string, TokenizedCode>();

const subscribers = new Map<string, Set<(result: TokenizedCode) => void>>();

const inFlightTokenizations = new Set<string>();

const normalizeLanguage = (language: string) => language.trim().toLowerCase();

const isPlainTextLanguage = (normalizedLanguage: string) =>
  PLAIN_TEXT_LANGUAGES.has(normalizedLanguage);

const getTokensCacheKey = (code: string, normalizedLanguage: string) => {
  const start = code.slice(0, 100);
  const end = code.length > 100 ? code.slice(-100) : "";
  return `${normalizedLanguage}:${code.length}:${start}:${end}`;
};

async function importHighlighterModule(): Promise<CodeBlockHighlighterModule> {
  try {
    const loaded = await import("./code-block-highlighter");
    highlighterModule = loaded;
    return loaded;
  } catch (error) {
    highlighterModulePromise = null;
    throw error;
  }
}

function loadHighlighterModule(): Promise<CodeBlockHighlighterModule> {
  if (highlighterModule) {
    return Promise.resolve(highlighterModule);
  }
  highlighterModulePromise ??= importHighlighterModule();
  return highlighterModulePromise;
}

function shikiThemeStyle(
  property: "backgroundColor" | "color",
  value: string | undefined
): CSSProperties {
  if (!value) {
    return {};
  }

  const [baseValue, ...variableDeclarations] = value.split(";");
  const style: CSSProperties & Record<string, string> = {};

  if (baseValue) {
    style[property] = baseValue;
  }

  for (const declaration of variableDeclarations) {
    const separatorIndex = declaration.indexOf(":");
    if (separatorIndex === -1) {
      continue;
    }

    const name = declaration.slice(0, separatorIndex).trim();
    const variableValue = declaration.slice(separatorIndex + 1).trim();

    if (name.startsWith("--") && variableValue) {
      style[name] = variableValue;
    }
  }

  return style;
}

function tokenizedFromResult(result: {
  bg?: string;
  fg?: string;
  tokens: ThemedToken[][];
}): TokenizedCode {
  return {
    style: {
      ...shikiThemeStyle("backgroundColor", result.bg),
      ...shikiThemeStyle("color", result.fg),
    },
    tokens: result.tokens,
  };
}

const createPlainTextTokens = (code: string): TokenizedCode => ({
  style: PLAIN_TEXT_STYLE,
  tokens: code.split("\n").map((line) =>
    line === ""
      ? []
      : [
          {
            content: line,
            offset: 0,
          },
        ]
  ),
});

const createRawTokens = (code: string): TokenizedCode => ({
  style: {
    backgroundColor: "transparent",
    color: "inherit",
  },
  tokens: code.split("\n").map((line) =>
    line === ""
      ? []
      : [
          {
            color: "inherit",
            content: line,
            offset: 0,
          },
        ]
  ),
});

const highlightCodeSync = (
  code: string,
  language: BundledLanguage
): TokenizedCode | null => {
  const normalizedLanguage = normalizeLanguage(language);
  if (isPlainTextLanguage(normalizedLanguage)) {
    return createPlainTextTokens(code);
  }

  const tokensCacheKey = getTokensCacheKey(code, normalizedLanguage);
  const cached = tokensCache.get(tokensCacheKey);
  if (cached) {
    return cached;
  }

  const result = highlighterModule?.tokenizeCodeSync(code, normalizedLanguage);
  if (!result) {
    return null;
  }

  const tokenized = tokenizedFromResult(result);
  tokensCache.set(tokensCacheKey, tokenized);
  return tokenized;
};

async function runHighlightCode(
  code: string,
  normalizedLanguage: string,
  tokensCacheKey: string
): Promise<void> {
  try {
    const loadedModule = await loadHighlighterModule();
    const result = await loadedModule.tokenizeCode(code, normalizedLanguage);
    const tokenized = tokenizedFromResult(result);

    tokensCache.set(tokensCacheKey, tokenized);

    const subs = subscribers.get(tokensCacheKey);
    if (subs) {
      for (const sub of subs) {
        sub(tokenized);
      }
      subscribers.delete(tokensCacheKey);
    }
  } catch (error) {
    console.error("Failed to highlight code:", error);
    subscribers.delete(tokensCacheKey);
  } finally {
    inFlightTokenizations.delete(tokensCacheKey);
  }
}

const subscribeHighlightCode = (
  code: string,
  language: BundledLanguage,
  onResult: (result: TokenizedCode) => void
): (() => void) | null => {
  const syncResult = highlightCodeSync(code, language);
  if (syncResult) {
    onResult(syncResult);
    return null;
  }

  const normalizedLanguage = normalizeLanguage(language);
  const tokensCacheKey = getTokensCacheKey(code, normalizedLanguage);
  let subs = subscribers.get(tokensCacheKey);
  if (!subs) {
    subs = new Set();
    subscribers.set(tokensCacheKey, subs);
  }
  subs.add(onResult);

  if (!inFlightTokenizations.has(tokensCacheKey)) {
    inFlightTokenizations.add(tokensCacheKey);
    void runHighlightCode(code, normalizedLanguage, tokensCacheKey);
  }

  return () => {
    const activeSubs = subscribers.get(tokensCacheKey);
    if (!activeSubs) {
      return;
    }
    activeSubs.delete(onResult);
    if (activeSubs.size === 0) {
      subscribers.delete(tokensCacheKey);
    }
  };
};

function withoutShikiBackground(style: CSSProperties): CSSProperties {
  const { backgroundColor: _backgroundColor, ...rest } =
    style as CSSProperties & Record<string, string | undefined>;
  const next = { ...rest };
  delete next["--shiki-dark-bg"];
  return next;
}

const CodeBlockBody = memo(
  ({
    codeClassName,
    colorPalette,
    preClassName,
    tokenized,
    useShikiBackground,
  }: {
    codeClassName?: string;
    colorPalette: CodeBlockColorPalette;
    preClassName?: string;
    tokenized: TokenizedCode;
    useShikiBackground: boolean;
  }) => {
    const preStyle = useMemo(
      () =>
        useShikiBackground
          ? tokenized.style
          : withoutShikiBackground(tokenized.style),
      [tokenized.style, useShikiBackground]
    );

    const keyedLines = useMemo(
      () => addKeysToTokens(tokenized.tokens),
      [tokenized.tokens]
    );

    return (
      <pre
        className={cn(
          "m-0 p-4 text-sm dark:!text-[var(--shiki-dark)]",
          useShikiBackground && "dark:!bg-[var(--shiki-dark-bg)]",
          preClassName
        )}
        style={preStyle}
      >
        <code
          className={cn(
            "font-mono text-sm",
            codeClassName
          )}
        >
          {keyedLines.map((keyedLine) => (
            <LineSpan
              colorPalette={colorPalette}
              key={keyedLine.key}
              keyedLine={keyedLine}
            />
          ))}
        </code>
      </pre>
    );
  },
  (prevProps, nextProps) =>
    prevProps.codeClassName === nextProps.codeClassName &&
    prevProps.colorPalette === nextProps.colorPalette &&
    prevProps.preClassName === nextProps.preClassName &&
    prevProps.tokenized === nextProps.tokenized &&
    prevProps.useShikiBackground === nextProps.useShikiBackground
);

CodeBlockBody.displayName = "CodeBlockBody";

const CodeBlockContainer = ({
  className,
  language,
  style,
  ...props
}: HTMLAttributes<HTMLDivElement> & { language: string }) => (
  <div
    className={cn(
      "group relative w-full overflow-hidden rounded-md border bg-background text-foreground",
      className
    )}
    data-language={language}
    style={{
      containIntrinsicSize: "auto 200px",
      contentVisibility: "auto",
      ...style,
    }}
    {...props}
  />
);

const CodeBlockContent = ({
  code,
  codeClassName,
  colorPalette = "shiki",
  language,
  preClassName,
  useShikiBackground = true,
}: {
  code: string;
  codeClassName?: string;
  colorPalette?: CodeBlockColorPalette;
  language: BundledLanguage;
  preClassName?: string;
  useShikiBackground?: boolean;
}) => {
  const syncTokens = useMemo(
    () => highlightCodeSync(code, language),
    [code, language]
  );

  const rawTokens = useMemo(
    () => (syncTokens ? null : createRawTokens(code)),
    [code, syncTokens]
  );

  const [asyncResult, setAsyncResult] = useState<{
    code: string;
    language: BundledLanguage;
    tokens: TokenizedCode;
  } | null>(null);

  useEffect(() => {
    if (syncTokens) {
      return;
    }

    let cancelled = false;

    const unsubscribe = subscribeHighlightCode(code, language, (result) => {
      if (!cancelled) {
        setAsyncResult({ code, language, tokens: result });
      }
    });

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [code, language, syncTokens]);

  const asyncTokens =
    asyncResult?.code === code && asyncResult.language === language
      ? asyncResult.tokens
      : null;
  const tokenized = syncTokens ?? asyncTokens ?? rawTokens ?? createRawTokens(code);

  return (
    <div className="relative overflow-auto">
      <CodeBlockBody
        codeClassName={codeClassName}
        colorPalette={colorPalette}
        preClassName={preClassName}
        tokenized={tokenized}
        useShikiBackground={useShikiBackground}
      />
    </div>
  );
};

export const CodeBlock = ({
  code,
  codeClassName,
  colorPalette = "shiki",
  language,
  preClassName,
  useShikiBackground = true,
  className,
  children,
  ...props
}: CodeBlockProps) => {
  return (
    <CodeBlockContainer className={className} language={language} {...props}>
      {children}
      <CodeBlockContent
        code={code}
        codeClassName={codeClassName}
        colorPalette={colorPalette}
        language={language}
        preClassName={preClassName}
        useShikiBackground={useShikiBackground}
      />
    </CodeBlockContainer>
  );
};
