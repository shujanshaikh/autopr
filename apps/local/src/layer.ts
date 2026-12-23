import { homedir } from "node:os";
import { join } from "node:path";

import { Layer } from "effect";

import { Accounts } from "./accounts";
import { Api } from "./api";
import { Approvals } from "./approvals";
import { Computer } from "./computer";
import { Git } from "./git";
import { Models } from "./models";
import { Store } from "./store";
import { Threads } from "./threads";

export interface Folders {
  readonly dataDir: string;
  readonly worktreesDir?: string | undefined;
}

export const localLayer = ({ dataDir, worktreesDir = join(homedir(), ".autopr", "worktrees") }: Folders) =>
  Api.layer.pipe(
    Layer.provide(Threads.layer),
    Layer.provide(Git.layer(worktreesDir)),
    Layer.provide(Models.layer),
    Layer.provideMerge(Layer.mergeAll(Accounts.layer, Approvals.layer)),
    Layer.provideMerge(Computer.layer(dataDir)),
    Layer.provideMerge(Store.layer(dataDir)),
  );
