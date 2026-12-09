export type ComposerInsert = { id: string; text: string };

export function quoteMarkdown(selection: string) {
  return selection
    .trim()
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .split("\n")
    .map((line) => (line.trim() ? `> ${line.trimEnd()}` : ">"))
    .join("\n");
}

export function appendQuote(current: string, selection: string) {
  const before = current.trimEnd();
  return `${before ? `${before}\n\n` : ""}${quoteMarkdown(selection)}\n\n`;
}

export function composerQuote(selection: string): ComposerInsert {
  return { id: crypto.randomUUID(), text: selection };
}
