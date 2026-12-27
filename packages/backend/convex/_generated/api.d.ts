/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as agentMetrics from "../agentMetrics.js";
import type * as autopilot from "../autopilot.js";
import type * as boatAccounts from "../boatAccounts.js";
import type * as pilots from "../pilots.js";
import type * as crons from "../crons.js";
import type * as drive from "../drive.js";
import type * as http from "../http.js";
import type * as imageUploads from "../imageUploads.js";
import type * as lib_action from "../lib/action.js";
import type * as lib_agentMetrics from "../lib/agentMetrics.js";
import type * as lib_agentModels from "../lib/agentModels.js";
import type * as lib_agentPersistence from "../lib/agentPersistence.js";
import type * as lib_agentRun from "../lib/agentRun.js";
import type * as lib_assistantPieces from "../lib/assistantPieces.js";
import type * as lib_auth from "../lib/auth.js";
import type * as lib_autopilot from "../lib/autopilot.js";
import type * as lib_boatAccount from "../lib/boatAccount.js";
import type * as lib_boatCredentials from "../lib/boatCredentials.js";
import type * as lib_boatOAuth from "../lib/boatOAuth.js";
import type * as lib_pilot from "../lib/pilot.js";
import type * as lib_cascadeDelete from "../lib/cascadeDelete.js";
import type * as lib_deletions from "../lib/deletions.js";
import type * as lib_drive from "../lib/drive.js";
import type * as lib_driveValidators from "../lib/driveValidators.js";
import type * as lib_errors from "../lib/errors.js";
import type * as lib_gitStatus from "../lib/gitStatus.js";
import type * as lib_gitWorkflow from "../lib/gitWorkflow.js";
import type * as lib_githubPullRequest from "../lib/githubPullRequest.js";
import type * as lib_modelScorecard from "../lib/modelScorecard.js";
import type * as lib_newThread from "../lib/newThread.js";
import type * as lib_nodeRuntime from "../lib/nodeRuntime.js";
import type * as lib_projectRecency from "../lib/projectRecency.js";
import type * as lib_projectSandbox from "../lib/projectSandbox.js";
import type * as lib_projectSettings from "../lib/projectSettings.js";
import type * as lib_r2 from "../lib/r2.js";
import type * as lib_recordingUploads from "../lib/recordingUploads.js";
import type * as lib_runtime from "../lib/runtime.js";
import type * as lib_sandboxCommandOutput from "../lib/sandboxCommandOutput.js";
import type * as lib_sandboxEnvironment from "../lib/sandboxEnvironment.js";
import type * as lib_sandboxEnvironmentUpdates from "../lib/sandboxEnvironmentUpdates.js";
import type * as lib_sandboxIdentity from "../lib/sandboxIdentity.js";
import type * as lib_sandboxPreviews from "../lib/sandboxPreviews.js";
import type * as lib_sandboxStatus from "../lib/sandboxStatus.js";
import type * as lib_screenshotArtifacts from "../lib/screenshotArtifacts.js";
import type * as lib_serverIdentity from "../lib/serverIdentity.js";
import type * as lib_subagent from "../lib/subagent.js";
import type * as lib_threadGitActions from "../lib/threadGitActions.js";
import type * as lib_threadMachine from "../lib/threadMachine.js";
import type * as lib_threadWorkspaces from "../lib/threadWorkspaces.js";
import type * as lib_threadWorktree from "../lib/threadWorktree.js";
import type * as lib_userPreferences from "../lib/userPreferences.js";
import type * as lib_userSettings from "../lib/userSettings.js";
import type * as lib_wallpapers from "../lib/wallpapers.js";
import type * as messages from "../messages.js";
import type * as projectActions from "../projectActions.js";
import type * as projects from "../projects.js";
import type * as purge from "../purge.js";
import type * as recordingArtifactActions from "../recordingArtifactActions.js";
import type * as recordingArtifacts from "../recordingArtifacts.js";
import type * as subagents from "../subagents.js";
import type * as threadMachineActions from "../threadMachineActions.js";
import type * as threads from "../threads.js";
import type * as userSettings from "../userSettings.js";
import type * as wallpapers from "../wallpapers.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  agentMetrics: typeof agentMetrics;
  autopilot: typeof autopilot;
  boatAccounts: typeof boatAccounts;
  pilots: typeof pilots;
  crons: typeof crons;
  drive: typeof drive;
  http: typeof http;
  imageUploads: typeof imageUploads;
  "lib/action": typeof lib_action;
  "lib/agentMetrics": typeof lib_agentMetrics;
  "lib/agentModels": typeof lib_agentModels;
  "lib/agentPersistence": typeof lib_agentPersistence;
  "lib/agentRun": typeof lib_agentRun;
  "lib/assistantPieces": typeof lib_assistantPieces;
  "lib/auth": typeof lib_auth;
  "lib/autopilot": typeof lib_autopilot;
  "lib/boatAccount": typeof lib_boatAccount;
  "lib/boatCredentials": typeof lib_boatCredentials;
  "lib/boatOAuth": typeof lib_boatOAuth;
  "lib/pilot": typeof lib_pilot;
  "lib/cascadeDelete": typeof lib_cascadeDelete;
  "lib/deletions": typeof lib_deletions;
  "lib/drive": typeof lib_drive;
  "lib/driveValidators": typeof lib_driveValidators;
  "lib/errors": typeof lib_errors;
  "lib/gitStatus": typeof lib_gitStatus;
  "lib/gitWorkflow": typeof lib_gitWorkflow;
  "lib/githubPullRequest": typeof lib_githubPullRequest;
  "lib/modelScorecard": typeof lib_modelScorecard;
  "lib/newThread": typeof lib_newThread;
  "lib/nodeRuntime": typeof lib_nodeRuntime;
  "lib/projectRecency": typeof lib_projectRecency;
  "lib/projectSandbox": typeof lib_projectSandbox;
  "lib/projectSettings": typeof lib_projectSettings;
  "lib/r2": typeof lib_r2;
  "lib/recordingUploads": typeof lib_recordingUploads;
  "lib/runtime": typeof lib_runtime;
  "lib/sandboxCommandOutput": typeof lib_sandboxCommandOutput;
  "lib/sandboxEnvironment": typeof lib_sandboxEnvironment;
  "lib/sandboxEnvironmentUpdates": typeof lib_sandboxEnvironmentUpdates;
  "lib/sandboxIdentity": typeof lib_sandboxIdentity;
  "lib/sandboxPreviews": typeof lib_sandboxPreviews;
  "lib/sandboxStatus": typeof lib_sandboxStatus;
  "lib/screenshotArtifacts": typeof lib_screenshotArtifacts;
  "lib/serverIdentity": typeof lib_serverIdentity;
  "lib/subagent": typeof lib_subagent;
  "lib/threadGitActions": typeof lib_threadGitActions;
  "lib/threadMachine": typeof lib_threadMachine;
  "lib/threadWorkspaces": typeof lib_threadWorkspaces;
  "lib/threadWorktree": typeof lib_threadWorktree;
  "lib/userPreferences": typeof lib_userPreferences;
  "lib/userSettings": typeof lib_userSettings;
  "lib/wallpapers": typeof lib_wallpapers;
  messages: typeof messages;
  projectActions: typeof projectActions;
  projects: typeof projects;
  purge: typeof purge;
  recordingArtifactActions: typeof recordingArtifactActions;
  recordingArtifacts: typeof recordingArtifacts;
  subagents: typeof subagents;
  threadMachineActions: typeof threadMachineActions;
  threads: typeof threads;
  userSettings: typeof userSettings;
  wallpapers: typeof wallpapers;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  r2: import("@convex-dev/r2/_generated/component.js").ComponentApi<"r2">;
};
