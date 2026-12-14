import { generateKeyPair, jwtVerify, SignJWT } from "jose";
import { describe, expect, it } from "vite-plus/test";

import {
  getWorkOSAccessTokenVerificationOptions,
  resolveWorkOSRequestAccessToken,
  WORKOS_ACCESS_TOKEN_HEADER,
} from "./workos-access-token";

const clientId = "client_test";
const { privateKey, publicKey } = await generateKeyPair("RS256");

async function accessToken(issuer: string, claims: Record<string, unknown> = {}) {
  return await new SignJWT({ client_id: clientId, sid: "session_test", exp: Math.floor(Date.now() / 1000) + 300, ...claims })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(issuer)
    .setSubject("user_test")
    .sign(privateKey);
}

describe("WorkOS access token issuer verification", () => {
  it.each([
    "https://api.workos.com",
    "https://api.workos.com/",
    `https://api.workos.com/user_management/${clientId}`,
  ])("accepts the trusted issuer %s", async (issuer) => {
    await expect(
      jwtVerify(
        await accessToken(issuer),
        publicKey,
        getWorkOSAccessTokenVerificationOptions(clientId),
      ),
    ).resolves.toMatchObject({
      payload: {
        client_id: clientId,
        iss: issuer,
        sub: "user_test",
      },
    });
  });

  it.each(["exp", "sid", "client_id"])("requires the %s claim", async (claim) => {
    const token = await accessToken("https://api.workos.com/", { [claim]: undefined });
    await expect(jwtVerify(token, publicKey, getWorkOSAccessTokenVerificationOptions(clientId)))
      .rejects.toMatchObject({ code: "ERR_JWT_CLAIM_VALIDATION_FAILED", claim });
  });

  it("rejects an unrelated issuer", async () => {
    await expect(
      jwtVerify(
        await accessToken("https://example.com"),
        publicKey,
        getWorkOSAccessTokenVerificationOptions(clientId),
      ),
    ).rejects.toThrow();
  });
});

describe("WorkOS request token routing", () => {
  it("keeps the WorkOS token separate from another protocol's bearer token", () => {
    const headers = new Headers({
      Authorization: "Bearer trigger-session-token",
      [WORKOS_ACCESS_TOKEN_HEADER]: "workos-access-token",
    });

    expect(
      resolveWorkOSRequestAccessToken({
        dedicatedHeader: headers.get(WORKOS_ACCESS_TOKEN_HEADER),
        authorization: headers.get("Authorization"),
      }),
    ).toBe("workos-access-token");
  });

  it("ignores a foreign Authorization token when the dedicated header is present", () => {
    expect(
      resolveWorkOSRequestAccessToken({
        dedicatedHeader: "",
        authorization: "Bearer trigger-session-token",
      }),
    ).toBeUndefined();
  });

  it("continues to support WorkOS bearer authentication for mobile routes", () => {
    expect(
      resolveWorkOSRequestAccessToken({
        dedicatedHeader: undefined,
        authorization: "Bearer mobile-workos-token",
      }),
    ).toBe("mobile-workos-token");
  });
});
