import { describe, expect, test } from "vite-plus/test";
import { resolveConfig } from "../../src/core/config.ts";
import { pollDeviceCode, requestDeviceCode } from "../../src/core/device.ts";
import { createMockFetch, jsonResponse } from "./helpers.ts";

describe("device flow", () => {
  test("requests a device code and normalizes the interval", async () => {
    const fetch = createMockFetch((url) => {
      expect(url).toBe("https://auth.openai.com/api/accounts/deviceauth/usercode");
      return jsonResponse({ device_auth_id: "dev_1", user_code: "ABCD-1234", interval: "5" });
    });
    const config = resolveConfig({ fetch });
    const device = await requestDeviceCode(config, () => 1_000);
    expect(device.deviceAuthId).toBe("dev_1");
    expect(device.userCode).toBe("ABCD-1234");
    expect(device.interval).toBe(5);
    expect(device.verificationUrl).toBe("https://auth.openai.com/codex/device");
    expect(device.expiresAt).toBe(1_000 + 15 * 60 * 1000);
  });

  test("surfaces disabled device login as a typed error", async () => {
    const fetch = createMockFetch(() => new Response("", { status: 404 }));
    const config = resolveConfig({ fetch });
    await expect(requestDeviceCode(config)).rejects.toMatchObject({ code: "device_code_disabled" });
  });

  test("maps malformed device responses to a typed auth error", async () => {
    const fetch = createMockFetch(() =>
      new Response("not json", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const config = resolveConfig({ fetch });

    await expect(requestDeviceCode(config)).rejects.toMatchObject({ code: "device_code_request_failed" });
  });

  test("treats 403/404/429 polls as pending and 200 as authorized", async () => {
    const statuses = [403, 404, 429];
    let call = 0;
    const fetch = createMockFetch(() => {
      const status = statuses[call++];
      if (status !== undefined) return new Response("", { status });
      return jsonResponse({ authorization_code: "ac_1", code_challenge: "chal", code_verifier: "ver" });
    });
    const config = resolveConfig({ fetch });
    const device = { deviceAuthId: "dev_1", userCode: "ABCD-1234" };

    // 403, 404, and 429 (Cloudflare challenge) are all "keep waiting".
    expect(await pollDeviceCode(config, device)).toEqual({ status: "pending" });
    expect(await pollDeviceCode(config, device)).toEqual({ status: "pending" });
    expect(await pollDeviceCode(config, device)).toEqual({ status: "pending" });
    expect(await pollDeviceCode(config, device)).toEqual({
      status: "authorized",
      authorizationCode: "ac_1",
      codeChallenge: "chal",
      codeVerifier: "ver",
    });
  });
});
