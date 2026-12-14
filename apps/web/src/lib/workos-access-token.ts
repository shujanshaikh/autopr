export const WORKOS_ACCESS_TOKEN_HEADER = "x-autopr-workos-access-token";

export function getWorkOSAccessTokenVerificationOptions(clientId: string) {
  return {
    algorithms: ["RS256"],
    requiredClaims: ["sub", "sid", "exp", "client_id"],
    issuer: [
      "https://api.workos.com",
      "https://api.workos.com/",
      `https://api.workos.com/user_management/${clientId}`,
    ],
  };
}

export function resolveWorkOSRequestAccessToken(options: {
  dedicatedHeader: string | null | undefined;
  authorization: string | null | undefined;
}) {
  if (options.dedicatedHeader !== null && options.dedicatedHeader !== undefined) {
    return options.dedicatedHeader.trim() || undefined;
  }

  if (!options.authorization?.startsWith("Bearer ")) {
    return undefined;
  }

  return options.authorization.slice("Bearer ".length).trim() || undefined;
}
