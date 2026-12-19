// Team-wide budgets, circuit breakers, and durable handoff logs.
//
// Pure helpers with no cloudflare:workers dependency so the validation and
// evaluation rules can be unit-tested directly under Node.

export interface TeamBudget {
  checkMinutesPerDay?: number;
  changesPerDay?: number;
  maxMergeFailures?: number;
  maxOpenQuestions?: number;
}

export interface TeamBudgetUsage {
  checkMinutesToday: number;
  changesToday: number;
  recentMergeFailures: number;
  openQuestions: number;
}

export interface TeamBudgetEvaluation {
  ok: boolean;
  tripped: boolean;
  reasons: string[];
  warnings: string[];
}

export const HANDOFF_KINDS = ["milestone", "handoff", "blocker"] as const;
export type HandoffKind = (typeof HANDOFF_KINDS)[number];

export const HANDOFF_TEXT_MAX = 2000;

export interface HandoffEntryInput {
  kind: HandoffKind;
  text: string;
  taskId: number | null;
}

const BUDGET_KEYS = [
  "checkMinutesPerDay",
  "changesPerDay",
  "maxMergeFailures",
  "maxOpenQuestions",
] as const satisfies readonly (keyof TeamBudget)[];

/** Validate and normalize a team budget object (non-negative integer caps). */
export function parseTeamBudget(raw: unknown): TeamBudget {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("budget must be an object with non-negative integer caps");
  }
  const input = raw as Record<string, unknown>;
  const out: TeamBudget = {};
  for (const key of BUDGET_KEYS) {
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      throw new Error(`${key} must be a non-negative integer`);
    }
    out[key] = value;
  }
  return out;
}

/**
 * Evaluate usage against a team's budget caps.
 * Warnings trigger at >= 80% utilization; tripping triggers at >= 100%.
 */
export function evaluateTeamBudget(budget: TeamBudget, usage: TeamBudgetUsage): TeamBudgetEvaluation {
  const reasons: string[] = [];
  const warnings: string[] = [];

  const checks: { label: string; cap: number | undefined; used: number }[] = [
    { label: "check minutes today", cap: budget.checkMinutesPerDay, used: usage.checkMinutesToday },
    { label: "changes today", cap: budget.changesPerDay, used: usage.changesToday },
    { label: "recent merge failures", cap: budget.maxMergeFailures, used: usage.recentMergeFailures },
    { label: "open questions", cap: budget.maxOpenQuestions, used: usage.openQuestions },
  ];

  for (const { label, cap, used } of checks) {
    if (cap === undefined) continue;
    if (cap === 0) {
      if (used > 0) {
        reasons.push(`${label} (${used}) exceeded cap (0)`);
      }
      continue;
    }
    const ratio = used / cap;
    if (used >= cap) {
      reasons.push(`${label} reached ${used}/${cap}`);
    } else if (ratio >= 0.8) {
      warnings.push(`${label} at ${Math.round(ratio * 100)}% (${used}/${cap})`);
    }
  }

  const tripped = reasons.length > 0;
  return { ok: !tripped, tripped, reasons, warnings };
}

/** Validate a durable team handoff log / milestone entry. */
export function validateHandoffEntry(raw: unknown): HandoffEntryInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("handoff entry must be an object");
  }
  const input = raw as Record<string, unknown>;
  const kind = typeof input.kind === "string" ? input.kind.trim().toLowerCase() : "";
  if (!(HANDOFF_KINDS as readonly string[]).includes(kind)) {
    throw new Error("kind must be milestone, handoff, or blocker");
  }
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text) {
    throw new Error("text is required");
  }
  if (text.length > HANDOFF_TEXT_MAX) {
    throw new Error(`text is at most ${HANDOFF_TEXT_MAX} characters`);
  }
  let taskId: number | null = null;
  if (input.taskId !== undefined && input.taskId !== null) {
    if (typeof input.taskId !== "number" || !Number.isFinite(input.taskId) || !Number.isInteger(input.taskId) || input.taskId <= 0) {
      throw new Error("taskId must be a positive integer");
    }
    taskId = input.taskId;
  }
  return { kind: kind as HandoffKind, text, taskId };
}
