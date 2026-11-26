const MAX_COMMAND_OUTPUT_BYTES = 50 * 1024;
const MAX_COMMAND_OUTPUT_LINES = 2_000;

interface TruncatedToolOutput {
  text: string;
  truncated: boolean;
  truncatedBy: "bytes" | "lines" | null;
  totalBytes: number;
  totalLines: number;
  outputBytes: number;
  outputLines: number;
}

/**
 * Bound command-like output by UTF-8 bytes and complete lines. Tail mode keeps
 * the final diagnostics that normally explain a failed command.
 */
export function truncateToolOutput(
  text: string,
  options: {
    direction?: "head" | "tail";
    maxBytes?: number;
    maxLines?: number;
  } = {},
): TruncatedToolOutput {
  const direction = options.direction ?? "head";
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? MAX_COMMAND_OUTPUT_BYTES));
  const maxLines = Math.max(1, Math.floor(options.maxLines ?? MAX_COMMAND_OUTPUT_LINES));
  const totalBytes = Buffer.byteLength(text, "utf8");
  const lines = splitOutputLines(text);
  const totalLines = lines.length;

  if (totalBytes <= maxBytes && totalLines <= maxLines) {
    return {
      text,
      truncated: false,
      truncatedBy: null,
      totalBytes,
      totalLines,
      outputBytes: totalBytes,
      outputLines: totalLines,
    };
  }

  const selected: string[] = [];
  let selectedBytes = 0;
  let truncatedBy: "bytes" | "lines" = totalLines > maxLines ? "lines" : "bytes";
  const indexes = direction === "head"
    ? Array.from({ length: Math.min(lines.length, maxLines) }, (_, index) => index)
    : Array.from(
        { length: Math.min(lines.length, maxLines) },
        (_, index) => lines.length - 1 - index,
      );

  for (const index of indexes) {
    const line = lines[index] ?? "";
    const separatorBytes = selected.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (selectedBytes + separatorBytes + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      if (selected.length === 0) {
        selected.push(truncateUtf8(line, maxBytes, direction));
      }
      break;
    }

    if (direction === "head") selected.push(line);
    else selected.unshift(line);
    selectedBytes += separatorBytes + lineBytes;
  }

  const preview = selected.join("\n");
  const omitted = truncatedBy === "bytes"
    ? `${Math.max(0, totalBytes - Buffer.byteLength(preview, "utf8"))} bytes`
    : `${Math.max(0, totalLines - selected.length)} lines`;
  const marker = `... ${omitted} truncated; showing ${direction} ...`;
  const output = direction === "head"
    ? `${preview}${preview ? "\n" : ""}${marker}`
    : `${marker}${preview ? `\n${preview}` : ""}`;

  return {
    text: output,
    truncated: true,
    truncatedBy,
    totalBytes,
    totalLines,
    outputBytes: Buffer.byteLength(output, "utf8"),
    outputLines: splitOutputLines(output).length,
  };
}

function splitOutputLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

function truncateUtf8(text: string, maxBytes: number, direction: "head" | "tail") {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return text;

  if (direction === "head") {
    let end = maxBytes;
    while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1;
    return buffer.subarray(0, end).toString("utf8");
  }

  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString("utf8");
}

export function toTextModelOutput(output: unknown) {
  const value =
    typeof output === "object" && output !== null && "content" in output && typeof output.content === "string"
      ? output.content
      : JSON.stringify(output);

  return {
    type: "text" as const,
    value: value ?? "",
  };
}
