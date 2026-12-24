// What a coordinator module (src/coordinator/*.ts) may use of ProjectCoordinator.
//
// Modules are plain functions whose first argument is the coordinator, `co`:
// `teamRow(co, id)` instead of `this.teamRow(id)`. The class keeps the Durable
// Object, its storage and the HTTP dispatch, and calls into modules with
// `teamRow(this, id)`. A member a module needs is listed here and is not
// `private` on the class; add it here when a moved function needs it.
// See docs/coordinator-modules.md.

import type { ProjectCoordinator } from "../coordinator";

export type Coord = Pick<ProjectCoordinator,
  | "sql"
  | "emit"
  | "meta"
  | "setMeta"
  | "agentName"
  | "humanOf"
  | "humanRef"
  | "memberOrAgent"
  | "resolveAgent"
  | "task"
  | "change"
  | "approval"
  | "createTask"
  | "assign"
  | "maybeEnqueue"
  | "directiveTargets"
  | "checkSecrets"
  | "context"
  | "decisionRows"
  | "explainedFor"
  | "humansMap"
  | "profile"
  | "project"
  | "projectKey"
  | "taskFrom"
  | "traceLimits"
  | "traceSettings"
  | "addAgent"
  | "limits"
  | "defaultLimits"
  | "isPrivate"
  | "mainVersion"
  | "activeIntents"
  | "armAlarm"
  | "contestAttempts"
  | "waitUntil"
  | "handoff"
  | "intentTask"
  | "mainRepo"
  | "recall"
  | "remoteUrl"
  | "skillsForTask"
  | "skillsForWork"
  | "store"
  | "taskMemory"
  | "undeclared"
  | "watchPushes"
>;
