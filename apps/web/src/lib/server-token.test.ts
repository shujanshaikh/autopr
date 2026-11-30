import { AUTOPR_SERVER_AUDIENCE, AUTOPR_SERVER_ISSUER } from "@autopr/backend/convex/lib/serverIdentity";
import { ConfigProvider, Effect, Redacted } from "effect";
import { exportPKCS8, exportSPKI, generateKeyPair, importSPKI, jwtVerify } from "jose";
import { describe, expect, it } from "vite-plus/test";

import { signServerToken } from "#/lib/server-token";

describe("signServerToken", () => {
  const withEnv = (env: Record<string, string>) => Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)));

  it("fails clearly when the signing key is not configured", async () => {
    const result = await Effect.runPromise(Effect.result(signServerToken("user_123")).pipe(withEnv({})));
    expect(result._tag).toBe("Failure");
  });

  it("signs a short-lived ES256 token Convex accepts as the given subject", async () => {
    const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
    const pem = (await exportPKCS8(privateKey)).replaceAll("\n", "\\n");
    const token = Redacted.value(await Effect.runPromise(signServerToken("user_123").pipe(withEnv({ AUTOPR_SERVER_JWT_PRIVATE_KEY: pem }))));
    const { payload, protectedHeader } = await jwtVerify(token, await importSPKI(await exportSPKI(publicKey), "ES256"), {
      issuer: AUTOPR_SERVER_ISSUER,
      audience: AUTOPR_SERVER_AUDIENCE,
    });
    expect(payload.sub).toBe("user_123");
    expect(protectedHeader).toMatchObject({ alg: "ES256", kid: AUTOPR_SERVER_AUDIENCE });
    expect(new URL(AUTOPR_SERVER_ISSUER).protocol).toBe("https:");
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(300);
    expect(payload.org_id).toBeUndefined();
  });

  it("carries the owner's organization, so work done for them keeps it", async () => {
    const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
    const pem = (await exportPKCS8(privateKey)).replaceAll("\n", "\\n");
    const token = Redacted.value(await Effect.runPromise(signServerToken("user_123", "org_9").pipe(withEnv({ AUTOPR_SERVER_JWT_PRIVATE_KEY: pem }))));
    const { payload } = await jwtVerify(token, await importSPKI(await exportSPKI(publicKey), "ES256"));
    expect(payload).toMatchObject({ sub: "user_123", org_id: "org_9" });
  });
});
