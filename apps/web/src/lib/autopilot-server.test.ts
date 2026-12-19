import { vi } from "vite-plus/test";

const tokens = vi.hoisted(() => [] as string[]);

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("./agent-turn-start-server", () => ({ startThreadAgentTurn: vi.fn() }));
vi.mock("./autopilot-pull-request", () => ({
  authorizeAutopilotPullRequest: () => Effect.succeed({ detail: { number: 7, headSha: "h", state: "open", mergeable: true } }),
}));
vi.mock("convex/nextjs", () => {
  const record = async (_ref: unknown, _args: unknown, options: { token: string }) => {
    tokens.push(options.token);
    return null;
  };
  return { fetchQuery: vi.fn(record), fetchMutation: vi.fn(record), fetchAction: record };
});

import { api } from "@autopr/backend/convex/_generated/api";
import { fetchMutation, fetchQuery } from "convex/nextjs";
import { getFunctionName } from "convex/server";
import { Effect, Layer } from "effect";
import { decodeJwt, exportPKCS8, generateKeyPair } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { startThreadAgentTurn } from "./agent-turn-start-server";
import { ApiError } from "./api-route-server";
import { asOwner, runAutopilotForThread } from "./autopilot-server";
import { ConvexServer } from "./convex-server";
import { GithubApi } from "./github-api";
import { ServerRuntime } from "./server-runtime";

beforeAll(async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  vi.stubEnv("AUTOPR_SERVER_JWT_PRIVATE_KEY", (await exportPKCS8(privateKey)).replaceAll("\n", "\\n"));
  vi.stubEnv("VITE_CONVEX_URL", "https://example.convex.cloud");
});
afterAll(() => vi.unstubAllEnvs());

describe("asOwner", () => {
  it("calls Convex as the owner outside a browser request, though the server runtime has its own Convex client", async () => {
    await ServerRuntime.runPromise(
      ConvexServer.use((convex) => convex.query(api.threads.get, { threadId: "thread-1" })).pipe(
        asOwner({ authorId: "user_owner", organizationId: "org_1" }),
      ),
    );

    expect(tokens.map((token) => decodeJwt(token))).toMatchObject([{ sub: "user_owner", org_id: "org_1" }]);
  });
});

it("reserves and settles the generation returned by the wake claim", async () => {
  const threadId = "thread-1";
  const review = { headSha: "h", status: "clean", updatedAt: 1 };
  vi.mocked(fetchQuery)
    .mockResolvedValueOnce({ threadId, projectId: "p", autopilot: { enabled: true, pullRequestKey: "acme/app#7", wakeGeneration: 2, review } })
    .mockResolvedValueOnce({ projectId: "p" });
  vi.mocked(fetchMutation)
    .mockResolvedValueOnce({ action: "start", wake: { kind: "ci", key: "ci:h" }, wakeGeneration: 4 })
    .mockResolvedValueOnce({ idle: false, gitBusy: false });
  vi.mocked(startThreadAgentTurn).mockReturnValueOnce(Effect.fail(new ApiError({ status: 409, code: "AGENT_RUN_ACTIVE", message: "Busy" })));

  await ServerRuntime.runPromise(runAutopilotForThread({ threadId, authorId: "user_owner" }).pipe(
    Effect.provide(Layer.mock(GithubApi)({
      pullRequestChecks: () => Effect.succeed({
        headSha: "h", truncated: false, checks: [{ id: "1", name: "CI", status: "failure", description: "", url: null }],
      }),
      pullRequestTimeline: () => Effect.succeed([]),
      unresolvedReviewThreads: () => Effect.succeed(0),
    })),
  ));

  expect(vi.mocked(startThreadAgentTurn).mock.calls[0]?.[1].automatic).toMatchObject({ wakeKey: "ci:h", wakeGeneration: 4 });
  const settlement = vi.mocked(fetchMutation).mock.calls.find(([ref]) => getFunctionName(ref) === "autopilot:settleWake");
  expect(settlement?.[1]).toEqual({ threadId, key: "ci:h", wakeGeneration: 4, outcome: "busy" });
});
