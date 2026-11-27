import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Redacted, Result } from "effect";
import { Base64Url } from "effect/encoding";
import { SessionCipher } from "../../src/server/cipher.ts";

const SECRET = "test-secret-please-change";
const encoder = new TextEncoder();

const withCipher = <A, E>(f: (cipher: SessionCipher["Service"]) => Effect.Effect<A, E>, secret = SECRET) =>
  SessionCipher.use(f).pipe(Effect.provide(SessionCipher.layer(Redacted.make(secret))));

/** The WebCrypto code sessions were written with before this package used `effect/crypto`. */
const legacy = {
  async sign(value: string) {
    const key = await crypto.subtle.importKey("raw", encoder.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
    ]);
    const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
    return `${value}.${Base64Url.encode(new Uint8Array(mac))}`;
  },
  async aesKey() {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(SECRET));
    return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  },
  async encrypt(plaintext: string) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.aesKey(), encoder.encode(plaintext));
    return `${Base64Url.encode(iv)}.${Base64Url.encode(new Uint8Array(ciphertext))}`;
  },
  async decrypt(payload: string) {
    const [iv = "", data = ""] = payload.split(".");
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: Uint8Array.from(Result.getOrThrow(Base64Url.decode(iv))) },
      await this.aesKey(),
      Uint8Array.from(Result.getOrThrow(Base64Url.decode(data))),
    );
    return new TextDecoder().decode(plaintext);
  },
};

describe("cookie signing", () => {
  it.effect("round-trips a signed value and rejects tampering or another secret", () =>
    Effect.gen(function* () {
      const signed = yield* withCipher((cipher) => cipher.sign("session-id"));
      assert.isTrue(signed.startsWith("session-id."));
      assert.deepStrictEqual(yield* withCipher((cipher) => cipher.unsign(signed)), Option.some("session-id"));
      assert.deepStrictEqual(
        yield* withCipher((cipher) => cipher.unsign(signed.replace("session-id", "evil-id"))),
        Option.none(),
      );
      assert.deepStrictEqual(yield* withCipher((cipher) => cipher.unsign(signed), "other-secret"), Option.none());
      assert.deepStrictEqual(yield* withCipher((cipher) => cipher.unsign("no-signature")), Option.none());
    }));

  it.effect("reads cookies signed before the rewrite", () =>
    Effect.gen(function* () {
      const signed = yield* Effect.promise(() => legacy.sign("session-id"));
      assert.strictEqual(yield* withCipher((cipher) => cipher.sign("session-id")), signed);
      assert.deepStrictEqual(yield* withCipher((cipher) => cipher.unsign(signed)), Option.some("session-id"));
    }));
});

describe("token encryption", () => {
  it.effect("round-trips, uses a fresh IV per call, and fails closed on the wrong secret", () =>
    Effect.gen(function* () {
      const plaintext = JSON.stringify({ accessToken: "at", refreshToken: "rt" });
      const a = yield* withCipher((cipher) => cipher.encrypt(plaintext));
      const b = yield* withCipher((cipher) => cipher.encrypt(plaintext));
      assert.notStrictEqual(a, b);
      assert.deepStrictEqual(yield* withCipher((cipher) => cipher.decrypt(a)), Option.some(plaintext));
      assert.deepStrictEqual(yield* withCipher((cipher) => cipher.decrypt(a), "nope"), Option.none());
      assert.deepStrictEqual(yield* withCipher((cipher) => cipher.decrypt("not-a-valid-ciphertext")), Option.none());
    }));

  it.effect("stays compatible with tokens encrypted before the rewrite", () =>
    Effect.gen(function* () {
      const old = yield* Effect.promise(() => legacy.encrypt("stored before"));
      assert.deepStrictEqual(yield* withCipher((cipher) => cipher.decrypt(old)), Option.some("stored before"));
      const fresh = yield* withCipher((cipher) => cipher.encrypt("stored after"));
      assert.strictEqual(yield* Effect.promise(() => legacy.decrypt(fresh)), "stored after");
    }));
});
