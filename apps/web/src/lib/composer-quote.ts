export type ComposerInsert = { id: string; text: string };

export function quoteMarkdown(selection: string) {
  return selection
    .replace(/\r\n?/g, "\n")
    .replace(/^\s*\n/, "")
    .replace(/\n\s*$/, "")
    .replace(/\n{3,}/g, "\n\n")
    .split("\n")
    .map((line) => (line.trim() ? `> ${line.trimEnd()}` : ">"))
    .join("\n");
}

export function appendQuote(current: string, selection: string) {
  const prefix = !current.trim() ? "" : current.endsWith("\n\n") ? current : current.endsWith("\n") ? `${current}\n` : `${current}\n\n`;
  return `${prefix}${quoteMarkdown(selection)}\n\n`;
}

export function composerQuote(selection: string): ComposerInsert {
  return { id: crypto.randomUUID(), text: selection };
}
