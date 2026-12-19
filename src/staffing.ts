// Declarative team staffing plans, capability tags, and spawn/idle delta computation.
//
// Kept pure (no cloudflare:workers imports) so the rules can be unit tested directly.

export const MAX_CONCURRENT_CAP = 50;
export const MAX_SLOTS = 20;
export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 32;

export const STAFFING_ROLES = ["member", "checker"] as const;
export type StaffingRole = (typeof STAFFING_ROLES)[number];

export const STAFFING_DIFFICULTIES = ["easy", "medium", "hard"] as const;
export type StaffingDifficulty = (typeof STAFFING_DIFFICULTIES)[number];

export interface StaffingSlot {
  id?: string;
  role: StaffingRole;
  tags: string[];
  difficulty?: StaffingDifficulty;
  count: number;
}

export interface StaffingPlan {
  maxConcurrent: number;
  slots: StaffingSlot[];
  webhookUrl?: string;
}

export interface StaffingMember {
  agent: string;
  role: "lead" | "member" | "checker";
  tags: string[];
  active: boolean;
}

export interface StaffingDelta {
  desired: number;
  active: number;
  toSpawn: StaffingSlot[];
  idleAgents: string[];
  needsAgent: boolean;
  idle: boolean;
}

/**
 * Normalize capability tags to unique lowercase alphanumeric/hyphen tokens.
 */
export function normalizeTags(raw: unknown): string[] {
  if (raw == null || raw === "") return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(",");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const tag = String(item ?? "")
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, "-")
      .replace(/[^a-z0-9-]/g, "")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, MAX_TAG_LENGTH);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/**
 * Validate and normalize a declarative staffing plan.
 */
export function parseStaffingPlan(raw: unknown): StaffingPlan {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("staffing plan must be an object with maxConcurrent and slots");
  }
  const obj = raw as Record<string, unknown>;

  const maxConcurrent = Number(obj.maxConcurrent);
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new Error("maxConcurrent must be a positive integer");
  }
  if (maxConcurrent > MAX_CONCURRENT_CAP) {
    throw new Error(`maxConcurrent cannot exceed ${MAX_CONCURRENT_CAP}`);
  }

  let webhookUrl: string | undefined;
  if (obj.webhookUrl != null && String(obj.webhookUrl).trim() !== "") {
    const candidate = String(obj.webhookUrl).trim();
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new Error("webhookUrl must be a valid http(s) URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("webhookUrl must use http:// or https://");
    }
    webhookUrl = parsed.toString();
  }

  const rawSlots = obj.slots ?? [];
  if (!Array.isArray(rawSlots)) {
    throw new Error("slots must be an array");
  }
  if (rawSlots.length > MAX_SLOTS) {
    throw new Error(`slots cannot exceed ${MAX_SLOTS}`);
  }

  const slots: StaffingSlot[] = rawSlots.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`slot ${idx} must be an object`);
    }
    const s = entry as Record<string, unknown>;
    const roleRaw = String(s.role ?? "member").trim().toLowerCase();
    if (roleRaw !== "member" && roleRaw !== "checker") {
      throw new Error(`slot ${idx} role must be "member" or "checker"`);
    }
    const count = Number(s.count ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > MAX_CONCURRENT_CAP) {
      throw new Error(`slot ${idx} count must be an integer between 1 and ${MAX_CONCURRENT_CAP}`);
    }
    let difficulty: StaffingDifficulty | undefined;
    if (s.difficulty != null && String(s.difficulty).trim() !== "") {
      const diff = String(s.difficulty).trim().toLowerCase();
      if (diff !== "easy" && diff !== "medium" && diff !== "hard") {
        throw new Error(`slot ${idx} difficulty must be "easy", "medium", or "hard"`);
      }
      difficulty = diff;
    }
    const slot: StaffingSlot = {
      role: roleRaw,
      tags: normalizeTags(s.tags),
      count,
    };
    if (typeof s.id === "string" && s.id.trim()) {
      slot.id = s.id.trim().slice(0, 64);
    }
    if (difficulty) {
      slot.difficulty = difficulty;
    }
    return slot;
  });

  const plan: StaffingPlan = { maxConcurrent, slots };
  if (webhookUrl) plan.webhookUrl = webhookUrl;
  return plan;
}

/**
 * Compute desired vs. active staffing so runners know which slots to spawn or scale down.
 */
export function computeStaffingDelta(
  plan: StaffingPlan,
  members: StaffingMember[],
  openTaskDifficulties: ReadonlyArray<string | null | undefined> = [],
): StaffingDelta {
  const activeMembers = members.filter((m) => m.active && m.role !== "lead");
  const totalSlotCount = plan.slots.reduce((sum, s) => sum + s.count, 0);
  const desired = Math.min(plan.maxConcurrent, totalSlotCount);
  const active = activeMembers.length;

  // No open tasks remain: nothing needs spawning and all active non-lead agents are idle.
  if (openTaskDifficulties.length === 0) {
    const idleAgents = activeMembers.map((m) => m.agent);
    return {
      desired,
      active,
      toSpawn: [],
      idleAgents,
      needsAgent: false,
      idle: idleAgents.length > 0,
    };
  }

  // Greedily assign active members to the most specific matching slots first.
  const slotOrder = plan.slots
    .map((slot, index) => ({ slot, index }))
    .sort((a, b) => b.slot.tags.length - a.slot.tags.length || a.index - b.index);

  const usedMembers = new Set<string>();
  const matchedBySlot = new Map<number, number>();

  for (const { slot, index } of slotOrder) {
    let matched = 0;
    for (const member of activeMembers) {
      if (matched >= slot.count) break;
      if (usedMembers.has(member.agent)) continue;
      if (member.role !== slot.role) continue;
      const memberTags = new Set(normalizeTags(member.tags));
      if (slot.tags.every((tag) => memberTags.has(tag))) {
        usedMembers.add(member.agent);
        matched += 1;
      }
    }
    matchedBySlot.set(index, matched);
  }

  // Compute remaining capacity under maxConcurrent and collect unmet slots.
  let remainingCapacity = Math.max(0, plan.maxConcurrent - active);
  const toSpawn: StaffingSlot[] = [];

  for (let i = 0; i < plan.slots.length; i++) {
    if (remainingCapacity <= 0) break;
    const slot = plan.slots[i];
    if (
      slot.difficulty &&
      !openTaskDifficulties.some((d) => d == null || d === "" || d.toLowerCase() === slot.difficulty)
    ) {
      continue;
    }
    const deficit = slot.count - (matchedBySlot.get(i) ?? 0);
    if (deficit <= 0) continue;
    const spawnCount = Math.min(deficit, remainingCapacity);
    const entry: StaffingSlot = {
      role: slot.role,
      tags: [...slot.tags],
      count: spawnCount,
    };
    if (slot.id) entry.id = slot.id;
    if (slot.difficulty) entry.difficulty = slot.difficulty;
    toSpawn.push(entry);
    remainingCapacity -= spawnCount;
  }

  const idleAgents = activeMembers
    .filter((m) => !usedMembers.has(m.agent))
    .map((m) => m.agent);

  return {
    desired,
    active,
    toSpawn,
    idleAgents,
    needsAgent: toSpawn.length > 0,
    idle: idleAgents.length > 0,
  };
}
