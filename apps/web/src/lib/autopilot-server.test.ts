import { vi } from "vite-plus/test";

const tokens = vi.hoisted(() => [] as string[]);

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("convex/nextjs", () => {
  const record = async (_ref: unknown, _args: unknown, options: { token: string }) => {
    tokens.push(options.token);
    return null;
  };
  return { fetchQuery: record, fetchMutation: record, fetchAction: record };
});

import { api } from "@autopr/backend/convex/_generated/api";
import { decodeJwt, exportPKCS8, generateKeyPair } from "jose";
import { describe, expect, it } from "vite-plus/test";

import { asOwner } from "./autopilot-server";
import { ConvexServer } from "./convex-server";
import { ServerRuntime } from "./server-runtime";

describe("asOwner", () => {
  it("calls Convex as the owner outside a browser request, though the server runtime has its own Convex client", async () => {
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    vi.stubEnv("AUTOPR_SERVER_JWT_PRIVATE_KEY", (await exportPKCS8(privateKey)).replaceAll("\n", "\\n"));
    vi.stubEnv("VITE_CONVEX_URL", "https://example.convex.cloud");

    await ServerRuntime.runPromise(
      ConvexServer.use((convex) => convex.query(api.threads.get, { threadId: "thread-1" })).pipe(
        asOwner({ authorId: "user_owner", organizationId: "org_1" }),
      ),
    );

    expect(tokens.map((token) => decodeJwt(token))).toMatchObject([{ sub: "user_owner", org_id: "org_1" }]);
  });
});
