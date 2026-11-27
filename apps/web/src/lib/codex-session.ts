import { Effect, Option, Schema } from "effect";

const CHATGPT_SESSION_COOKIE_NAME = "lwc_session";

export type CodexPublicSession = {
  status: "unauthenticated" | "pending" | "authenticated" | "expired" | "error";
  user?: {
    accountId: string;
    email?: string;
    name?: string;
    plan?: string;
  };
};

export type StoredCodexSessionLink = {
  version: 1;
  provider: "openai-codex";
  type: "login-with-chatgpt-session";
  sessionCookieHeader: string;
};

export type ResolvedCodexSession = {
  cookieHeader: string;
  request: Request;
  session: CodexPublicSession;
  source: "request" | "account";
};

function normalizedSessionCookieHeader(value: string) {
  return `${CHATGPT_SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`;
}

export function getChatGPTSessionCookieHeader(request: Request) {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) {
    return undefined;
  }

  for (const part of cookieHeader.split(";")) {
    const separatorIndex = part.indexOf("=");
    if (separatorIndex === -1 || part.slice(0, separatorIndex).trim() !== CHATGPT_SESSION_COOKIE_NAME) {
      continue;
    }

    const rawValue = part.slice(separatorIndex + 1).trim();
    try {
      return normalizedSessionCookieHeader(decodeURIComponent(rawValue));
    } catch {
      return normalizedSessionCookieHeader(rawValue);
    }
  }

  return undefined;
}

export function requestWithChatGPTSession(request: Request, sessionCookieHeader: string) {
  const headers = new Headers(request.headers);
  const otherCookies = (headers.get("cookie") ?? "")
    .split(";")
    .map((cookie) => cookie.trim())
    .filter(Boolean)
    .filter((cookie) => cookie.split("=", 1)[0]?.trim() !== CHATGPT_SESSION_COOKIE_NAME);

  headers.set("cookie", [...otherCookies, sessionCookieHeader].join("; "));

  // TanStack and its server adapters may hand us a Request created by a
  // different Fetch/Undici realm. Passing that object back to `new Request`
  // makes Node read incompatible private fields and throws before Codex auth
  // can run. Session resolution only needs request metadata, so rebuild from
  // primitives and deliberately omit the (possibly consumed) request body.
  return new Request(request.url, {
    method: request.method,
    headers,
  });
}

export function getCodexSessionCookieHeaders(
  request: Request,
  accountCookieHeader?: string,
) {
  return [getChatGPTSessionCookieHeader(request), accountCookieHeader].filter(
    (cookieHeader, index, cookieHeaders): cookieHeader is string =>
      Boolean(cookieHeader) && cookieHeaders.indexOf(cookieHeader) === index,
  );
}

export function createStoredCodexSessionLink(sessionCookieHeader: string): StoredCodexSessionLink {
  return {
    version: 1,
    provider: "openai-codex",
    type: "login-with-chatgpt-session",
    sessionCookieHeader,
  };
}

const StoredCodexSessionLinkJson = Schema.fromJsonString(Schema.Struct({
  version: Schema.Literal(1),
  provider: Schema.Literal("openai-codex"),
  type: Schema.Literal("login-with-chatgpt-session"),
  sessionCookieHeader: Schema.String,
}));

/** A stored link, when it is well-formed and holds exactly one normalized Codex session cookie. */
export function parseStoredCodexSessionLink(value: string): StoredCodexSessionLink | undefined {
  return Schema.decodeUnknownOption(StoredCodexSessionLinkJson)(value).pipe(
    Option.filter(({ sessionCookieHeader }) =>
      getChatGPTSessionCookieHeader(new Request("https://autopr.local", { headers: { cookie: sessionCookieHeader } }))
        === sessionCookieHeader),
    Option.map(({ sessionCookieHeader }) => createStoredCodexSessionLink(sessionCookieHeader)),
    Option.getOrUndefined,
  );
}

/**
 * The Codex session a request acts as: the device's own cookie session while
 * it is signed in or signing in, else the account's stored session, else the
 * device's session as it is.
 */
export const resolveCodexSession = Effect.fnUntraced(function* <E1, R1, E2, R2>(options: {
  request: Request;
  getSession: (request: Request) => Effect.Effect<CodexPublicSession, E1, R1>;
  loadAccountCookieHeader: Effect.Effect<string | undefined, E2, R2>;
}): Effect.fn.Return<ResolvedCodexSession | undefined, E1 | E2, R1 | R2> {
  const requestCookieHeader = getChatGPTSessionCookieHeader(options.request);
  let requestSession: CodexPublicSession | undefined;

  if (requestCookieHeader) {
    requestSession = yield* options.getSession(options.request);
    if (requestSession.status === "authenticated" || requestSession.status === "pending") {
      return { cookieHeader: requestCookieHeader, request: options.request, session: requestSession, source: "request" };
    }
  }

  const accountCookieHeader = yield* options.loadAccountCookieHeader;
  if (accountCookieHeader && accountCookieHeader !== requestCookieHeader) {
    const accountRequest = requestWithChatGPTSession(options.request, accountCookieHeader);
    const accountSession = yield* options.getSession(accountRequest);
    if (accountSession.status === "authenticated") {
      return { cookieHeader: accountCookieHeader, request: accountRequest, session: accountSession, source: "account" };
    }
  }

  if (!requestCookieHeader || !requestSession) return undefined;
  return { cookieHeader: requestCookieHeader, request: options.request, session: requestSession, source: "request" };
});
