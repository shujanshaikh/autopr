import type { AuthConfig } from 'convex/server';

import { AUTOPR_SERVER_AUDIENCE, AUTOPR_SERVER_ISSUER } from './lib/serverIdentity';

const clientId = process.env.WORKOS_CLIENT_ID;
const serverJwks = process.env.AUTOPR_SERVER_JWKS;

export default {
  providers: [
    {
      type: 'customJwt',
      issuer: 'https://api.workos.com/',
      algorithm: 'RS256',
      jwks: `https://api.workos.com/sso/jwks/${clientId}`,
      applicationID: clientId,
    },
    {
      type: 'customJwt',
      issuer: `https://api.workos.com/user_management/${clientId}`,
      algorithm: 'RS256',
      jwks: `https://api.workos.com/sso/jwks/${clientId}`,
    },
    ...(serverJwks
      ? [{
          type: 'customJwt' as const,
          issuer: AUTOPR_SERVER_ISSUER,
          algorithm: 'ES256' as const,
          jwks: `data:text/plain;charset=utf-8;base64,${btoa(serverJwks)}`,
          applicationID: AUTOPR_SERVER_AUDIENCE,
        }]
      : []),
  ],
} satisfies AuthConfig;
