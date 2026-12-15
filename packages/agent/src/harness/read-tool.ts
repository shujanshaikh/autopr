import { Effect, Schema } from "effect";

import type { SandboxSession } from "../sandbox/handle";
import { sdkCall } from "../sandbox/sdk-attach";
import { toolInput } from "../tool";
import { toolResultOutput } from "./conversation";
import { machinePath, OUTPUT_BYTES, OUTPUT_LINES, runGuestScript } from "./guest";
import { readImage } from "./image";
import { ToolFailed, type MachineTool } from "./machine-tool";

const MAX_FILE_BYTES = 50 * 1_048_576;
const MAX_IMAGE_BYTES = 3_750_000;
const MAX_IMAGE_SIDE = 2_000;
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp)$/i;

const SCRIPT = `const stat = fs.statSync(input.path);
if (stat.isDirectory()) fail(input.path + " is a directory. Use bash with ls to list it.");
if (stat.size > input.maxBytes) fail(input.path + " is " + stat.size + " bytes, too large to read. Use bash with sed -n, head or grep to read part of it.");
let text;
try { text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(input.path)); } catch { fail(input.path + " is not UTF-8 text. Use bash to inspect it."); }
const lines = text.split("\\n");
if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
const first = input.offset - 1;
if (first > 0 && first >= lines.length) fail("Offset " + input.offset + " is past the end of " + input.path + ", which has " + lines.length + " lines.");
const shown = [];
let used = 0;
for (const line of lines.slice(first, first + input.limit)) {
  used += Buffer.byteLength(line) + 1;
  if (used > input.budget) break;
  shown.push(line);
}
say({ shown: shown.length, total: lines.length, wide: shown.length === 0 ? used : 0 }, shown.join("\\n"));
`;

const decodeHeader = Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({
  shown: Schema.Natural,
  total: Schema.Natural,
  wide: Schema.Natural,
})));

const ReadInput = Schema.Struct({
  path: Schema.String.annotate({ description: "Path of the file, relative to the repository or absolute" }),
  offset: Schema.optional(Schema.Finite.annotate({ description: "Line to start from, counted from 1" })),
  limit: Schema.optional(Schema.Finite.annotate({ description: "Most lines to read" })),
});

const readText = Effect.fnUntraced(function* (session: SandboxSession, path: string, input: typeof ReadInput.Type) {
  const offset = Math.max(1, Math.floor(input.offset ?? 1));
  const limit = Math.min(OUTPUT_LINES, Math.max(1, Math.floor(input.limit ?? OUTPUT_LINES)));
  const { header, body } = yield* runGuestScript(session, SCRIPT, { path, offset, limit, budget: OUTPUT_BYTES, maxBytes: MAX_FILE_BYTES });
  const { shown, total, wide } = yield* Effect.orDie(decodeHeader(header));
  if (wide > 0) {
    return `[Line ${offset} of ${total} is ${wide} bytes, above the ${OUTPUT_BYTES} byte limit. Use bash: sed -n '${offset}p' ${input.path} | head -c ${OUTPUT_BYTES}]`;
  }
  const last = offset + shown - 1;
  if (last >= total) return body || "(empty file)";
  return `${body}\n\n[Showing lines ${offset}-${last} of ${total}. Use offset=${last + 1} to continue.]`;
});

const loadImage = Effect.fnUntraced(function* (session: SandboxSession, path: string) {
  const bytes = yield* sdkCall(session.sandbox.id, () => session.sdk.files.read(path, { as: "bytes" }));
  const image = readImage(bytes);
  if (!image) return yield* new ToolFailed({ message: `${path} is not a readable PNG, JPEG, GIF or WebP image.` });
  if (bytes.byteLength > MAX_IMAGE_BYTES || Math.max(image.width, image.height) > MAX_IMAGE_SIDE) {
    return yield* new ToolFailed({
      message: `${path} is ${image.width}x${image.height} pixels and ${bytes.byteLength} bytes. Images can be at most ${MAX_IMAGE_SIDE} pixels a side and ${MAX_IMAGE_BYTES} bytes. Scale or crop it into a new file with bash, then read that.`,
    });
  }
  return { ...image, bytes };
});

export function readTool(session: SandboxSession): MachineTool<typeof ReadInput.Type> {
  const images = new Map<string, Effect.Success<ReturnType<typeof loadImage>>>();
  return {
    name: "read",
    description: `Read a file. Text comes back as it is in the file, up to ${OUTPUT_LINES} lines or ${OUTPUT_BYTES / 1_024} KB; use offset and limit for more. PNG, JPEG, GIF and WebP files are shown to you as images.`,
    inputSchema: toolInput(ReadInput),
    call: Effect.fnUntraced(function* (input, toolCallId) {
      const path = machinePath(session, input.path);
      if (!IMAGE_FILE.test(path)) return yield* readText(session, path, input);
      const image = yield* loadImage(session, path);
      images.set(toolCallId, image);
      return `Image ${input.path} (${image.mediaType}, ${image.width}x${image.height})`;
    }),
    toModelOutput: ({ output, toolCallId }) => {
      const image = images.get(toolCallId);
      if (!image) return toolResultOutput("read", output);
      images.delete(toolCallId);
      return {
        type: "content",
        value: [
          { type: "text", text: output.text },
          { type: "file", mediaType: image.mediaType, data: { type: "data", data: image.bytes } },
        ],
      };
    },
  };
}
