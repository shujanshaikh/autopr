import { Config, Context, Effect, Layer, Option, Redacted, Result } from "effect";
import { Aead, Digest, Mac, SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const IV_BYTES = 12;

/**
 * Signs session cookies (HMAC-SHA256, `value.signature`) and encrypts tokens
 * at rest (AES-256-GCM keyed by SHA-256 of the secret, `iv.ciphertext`), both
 * base64url. Tampered or foreign input reads as `None`.
 */
export class SessionCipher extends Context.Service<
  SessionCipher,
  {
    readonly sign: (value: string) => Effect.Effect<string>;
    readonly unsign: (signed: string) => Effect.Effect<Option.Option<string>>;
    readonly encrypt: (plaintext: string) => Effect.Effect<string>;
    readonly decrypt: (payload: string) => Effect.Effect<Option.Option<string>>;
  }
>()("@autopr/chatgpt/server/cipher/SessionCipher") {
  static readonly layer = (secret: Redacted.Redacted<string>): Layer.Layer<SessionCipher> =>
    Layer.effect(SessionCipher, make(secret)).pipe(Layer.provide(cryptoLayer));

  /** A random secret: sessions do not survive a restart or span instances. */
  static readonly layerEphemeral: Layer.Layer<SessionCipher> = Layer.unwrap(
    Effect.gen(function* () {
      yield* Effect.logWarning(
        "[login-with-chatgpt] No secret configured. Using an ephemeral one: sessions won't survive restarts or span instances. Set LWC_SECRET in production.",
      );
      return SessionCipher.layer(Redacted.make(yield* randomToken(32)));
    }).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
  );

  /** Reads the secret from `LWC_SECRET` (or `LOGIN_WITH_CHATGPT_SECRET`), falling back to an ephemeral one. */
  static readonly layerConfig: Layer.Layer<SessionCipher, Config.ConfigError> = Layer.unwrap(
    Effect.map(
      Config.option(Config.Redacted("LWC_SECRET").pipe(Config.orElse(() => Config.Redacted("LOGIN_WITH_CHATGPT_SECRET")))),
      Option.match({ onNone: () => SessionCipher.layerEphemeral, onSome: SessionCipher.layer }),
    ),
  );
}

const cryptoLayer = Layer.mergeAll(Aead.layerWebCrypto, Mac.layerWebCrypto, Digest.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto),
);

/** `bytes` cryptographically random bytes as a base64url string. */
export const randomToken = (bytes: number) =>
  Effect.map(SecureRandom.SecureRandom.use((random) => random.randomBytes(bytes)), Base64Url.encode);

const make = Effect.fnUntraced(function* (secret: Redacted.Redacted<string>) {
  const aead = yield* Aead.Aead;
  const mac = yield* Mac.Mac;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;

  const secretBytes = encoder.encode(Redacted.value(secret));
  // A secret that WebCrypto rejects as a key is a configuration bug.
  const macKey = yield* Effect.orDie(Mac.key(Mac.hmacSha256, secretBytes));
  const aeadKey = yield* Effect.orDie(
    Effect.flatMap(digest.digest(Digest.sha256, secretBytes), (bytes) => Aead.key(Aead.aes256Gcm, bytes)),
  );

  const decode = (value: string) => Result.getSuccess(Base64Url.decode(value));

  return SessionCipher.of({
    sign: (value) =>
      mac.sign(macKey, encoder.encode(value)).pipe(
        Effect.map((tag) => `${value}.${Base64Url.encode(tag)}`),
        Effect.orDie,
      ),
    unsign: Effect.fnUntraced(function* (signed) {
      const index = signed.lastIndexOf(".");
      if (index <= 0) return Option.none();
      const value = signed.slice(0, index);
      const tag = decode(signed.slice(index + 1));
      if (Option.isNone(tag)) return Option.none();
      const valid = yield* mac.verify(macKey, tag.value, encoder.encode(value)).pipe(Effect.orElseSucceed(() => false));
      return valid ? Option.some(value) : Option.none();
    }),
    encrypt: Effect.fnUntraced(function* (plaintext) {
      const nonce = yield* random.randomBytes(IV_BYTES);
      const sealed = yield* Effect.orDie(aead.encrypt(aeadKey, encoder.encode(plaintext), { nonce }));
      return `${Base64Url.encode(nonce)}.${Base64Url.encode(sealed)}`;
    }),
    decrypt: Effect.fnUntraced(function* (payload) {
      const [noncePart, dataPart] = payload.split(".");
      const nonce = decode(noncePart ?? "");
      const data = decode(dataPart ?? "");
      if (!noncePart || !dataPart || Option.isNone(nonce) || Option.isNone(data)) return Option.none();
      return yield* aead.decrypt(aeadKey, data.value, { nonce: nonce.value }).pipe(
        Effect.map((plaintext) => Option.some(decoder.decode(plaintext))),
        Effect.orElseSucceed(() => Option.none<string>()),
      );
    }),
  });
});
