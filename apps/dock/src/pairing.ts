import { api } from "@autopr/backend/convex/_generated/api";
import { formatPairingCode, PAIRING_TTL_MS } from "@autopr/shared/dock";
import { Console, Effect, Option, Redacted, Stdio, Stream } from "effect";
import { Prompt } from "effect/cli";
import { SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";
import { renderUnicodeCompact } from "uqr";

import { UserError } from "./errors";
import { Relay } from "./relay";
import { thisMachine } from "./session";
import type { Site } from "./site";
import type { Pairing } from "./state";

const requireTerminal = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  if ((yield* stdio.stdinIsTerminal) && (yield* stdio.stdoutIsTerminal)) return;
  return yield* new UserError({
    message: "This machine is not paired yet. Run \"autopr dock\" once in a terminal to pair it, so the code never ends up in a log.",
  });
});

export const approval = Effect.fnUntraced(function* (token: string) {
  const relay = yield* Relay;
  return yield* relay.updates(api.devices.pairingStatus, { token }).pipe(
    Stream.filter((pairing) => pairing.status !== "waiting"),
    Stream.runHead,
    Effect.timeoutOption(PAIRING_TTL_MS),
    Effect.map((found) => Option.filter(Option.flatten(found), (pairing) => pairing.status === "approved")),
  );
});

export const pair = Effect.fn("pair")(function* (site: Site) {
  yield* requireTerminal;
  const relay = yield* Relay;
  const random = yield* SecureRandom.SecureRandom;
  const token = Hex.encode(yield* random.randomBytes(32));
  const machine = yield* thisMachine;
  for (;;) {
    const { code } = yield* relay.mutation(api.devices.startPairing, { token, machine });
    const shown = formatPairingCode(code);
    const link = `${site.origin}/devices/pair?code=${shown}`;
    yield* Console.log([
      "",
      "Pair this machine with your Autopr account.",
      "",
      renderUnicodeCompact(link),
      "",
      `  Open    ${link}`,
      `  Code    ${shown}`,
      `  Machine ${machine.hostname} (${machine.platform}/${machine.arch})`,
      "",
      "Only approve a code from a machine you are setting up yourself. Waiting for approval…",
    ].join("\n"));
    const approved = yield* approval(token);
    if (Option.isNone(approved)) {
      yield* Console.log("That code expired. Here is a new one.");
      continue;
    }
    const { name, accountLabel } = approved.value;
    yield* Console.log(`\nApproved by ${accountLabel}, with the device name "${name}".`);
    const accept = yield* Prompt.run(Prompt.Confirm({ message: "Are that account and that name yours?" }));
    const paired = yield* relay.mutation(api.devices.finishPairing, { token, accept });
    if (!accept) return yield* new UserError({ message: "Nothing was paired. Run \"autopr dock\" again for a new code." });
    if (!paired) return yield* new UserError({ message: "The pairing code expired before you confirmed it. Run \"autopr dock\" again." });
    return { token: Redacted.make(token), convexUrl: site.convexUrl, name, accountLabel } satisfies Pairing;
  }
}, Effect.catchTags({
  RelayError: (error) => new UserError({ message: `Could not pair this machine: ${error.message}` }),
  QuitError: () => new UserError({ message: "Pairing was cancelled." }),
}));
