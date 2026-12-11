import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeCrypto from "@effect/platform-node-shared/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as NodeStdio from "@effect/platform-node-shared/NodeStdio";
import * as NodeTerminal from "@effect/platform-node-shared/NodeTerminal";
import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { Commands } from "./commands";
import { DockControl } from "./control";
import { Files } from "./files";
import { Host } from "./host";
import { DockPaths } from "./paths";
import { DockStore } from "./state";

export const NodeLayer = NodeChildProcessSpawner.layer.pipe(Layer.provideMerge(Layer.mergeAll(
  NodeFileSystem.layer,
  NodePath.layer,
  NodeStdio.layer,
  NodeTerminal.layer,
  NodeCrypto.layerDigest,
  NodeCrypto.layerSecureRandom,
  FetchHttpClient.layer,
  Host.layer,
)));

export const PlatformLayer = Layer.mergeAll(Commands.layer, DockControl.layer, DockStore.layer, Files.layer).pipe(
  Layer.provideMerge(DockPaths.layer),
  Layer.provideMerge(NodeLayer),
);
