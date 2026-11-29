"use node";

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import { Effect, Schema } from "effect";

import { ClientError } from "./errors";

const IV_BYTES = 12;
const TAG_BYTES = 16;

const decodeValues = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)));

const environmentKey = Effect.suspend(() => {
  const secret = process.env.AUTOPR_ENV_SECRET;
  return secret
    ? Effect.succeed(createHash("sha256").update(secret).digest())
    : Effect.fail(new ClientError({
        code: "ENVIRONMENT_SECRET_MISSING",
        message: "Environment variables are unavailable: set AUTOPR_ENV_SECRET on the Convex deployment.",
      }));
});

export const encryptEnvironment = (values: Readonly<Record<string, string>>) => Effect.map(environmentKey, (key) => {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const sealed = Buffer.concat([cipher.update(JSON.stringify(values), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return `${iv.toString("base64url")}.${sealed.toString("base64url")}`;
});

export const decryptEnvironment = (payload: string) => Effect.flatMap(environmentKey, (key) => Effect.try({
  try: () => {
    const [ivPart = "", dataPart = ""] = payload.split(".");
    const data = Buffer.from(dataPart, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivPart, "base64url"));
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
    const plaintext = Buffer.concat([decipher.update(data.subarray(0, data.length - TAG_BYTES)), decipher.final()]).toString("utf8");
    return decodeValues(plaintext);
  },
  catch: () => new ClientError({
    code: "ENVIRONMENT_DECRYPT_FAILED",
    message: "Could not read this project's environment variables. Was AUTOPR_ENV_SECRET changed?",
  }),
}));
