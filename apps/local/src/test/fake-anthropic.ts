import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";

export type Step =
  | { readonly text: string }
  | { readonly tool: string; readonly input: unknown }
  | { readonly hang: true }
  | { readonly fail: string };

const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

function events(step: Exclude<Step, { hang: true } | { fail: string }>, id: number) {
  const block = "text" in step
    ? { start: { type: "text", text: "" }, delta: { type: "text_delta", text: step.text }, reason: "end_turn" }
    : {
        start: { type: "tool_use", id: `toolu_${id}`, name: step.tool, input: {} },
        delta: { type: "input_json_delta", partial_json: JSON.stringify(step.input) },
        reason: "tool_use",
      };
  return [
    { type: "message_start", message: { id: `msg_${id}`, type: "message", role: "assistant", model: "claude-test", content: [], stop_reason: null, stop_sequence: null, usage } },
    { type: "content_block_start", index: 0, content_block: block.start },
    { type: "content_block_delta", index: 0, delta: block.delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: block.reason, stop_sequence: null }, usage: { output_tokens: 20 } },
    { type: "message_stop" },
  ];
}

export async function fakeAnthropic(...steps: Step[]) {
  const requests: string[] = [];
  let next = 0;
  const server = createServer((request, response) => {
    const pieces: Buffer[] = [];
    request.on("data", (piece: Buffer) => pieces.push(piece));
    request.on("end", () => {
      const raw = Buffer.concat(pieces);
      const body = (request.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw).toString("utf8");
      requests.push(body);
      if (!body.includes("\"stream\":true")) {
        response.writeHead(200, { "content-type": "application/json" });
        const text = body.includes("name coding conversations") ? "{\"title\":\"Add a greeting\",\"branch\":\"add-greeting\"}" : "{\"subject\":\"Add a greeting\"}";
        response.end(JSON.stringify({ id: "msg", type: "message", role: "assistant", model: "claude-test", content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage }));
        return;
      }
      const step = steps[next] ?? { text: "Nothing left to do." };
      next += 1;
      if ("fail" in step) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: step.fail } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      if ("hang" in step) {
        response.write(": waiting\n\n");
        return;
      }
      for (const event of events(step, next)) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
