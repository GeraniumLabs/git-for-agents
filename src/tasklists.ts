/**
 * Task id lists: a task's dependsOn (depends_on) and related.
 *
 * Both are stored as JSON text. Reading must never throw: one bad row (a
 * string such as "high" saved where a list belonged) used to take down
 * list_work, the task page and every task delete on the board. Writing must
 * refuse anything that isn't a list of task ids, with a 400 that says why.
 */

/** A stored id list, read leniently: anything that isn't a JSON list of positive whole numbers counts as empty, and stray entries are dropped. */
export function readIds(raw: unknown): number[] {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x): x is number => Number.isInteger(x) && x > 0))];
}

/** The ids that are still in `live`, in order. A deleted task's id is dropped, never looked up. */
export function keepIds(ids: number[], live: Set<number>): number[] {
  return ids.filter((id) => live.has(id));
}

export class TaskListError extends Error {}

const PRIORITY_WORDS = ["urgent", "high", "normal", "low"];

/**
 * A list of task ids from a request field, strictly. Left out (undefined or
 * null) is an empty list. Entries may be numbers or "12" / "#12". Anything
 * else (a string, a number on its own, an object, a list with a non-id in it)
 * is refused with a message naming the field.
 */
export function parseIds(field: string, value: unknown): number[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    const hint = typeof value === "string" && PRIORITY_WORDS.includes(value.trim().toLowerCase())
      ? ` "${value}" looks like a priority; pass it as priority, not ${field}.`
      : typeof value === "number" ? ` Wrap a single task in a list: [${value}].` : "";
    throw new TaskListError(`${field} must be a list of task ids, like [12, 15]; got ${describe(value)}.${hint}`);
  }
  const ids: number[] = [];
  for (const x of value) {
    const n = typeof x === "number" ? x : typeof x === "string" && /^\s*#?\d+\s*$/.test(x) ? Number(x.replace(/[#\s]/g, "")) : NaN;
    if (!Number.isInteger(n) || n <= 0) throw new TaskListError(`${field} must be a list of task ids, like [12, 15]; ${describe(x)} is not a task id`);
    ids.push(n);
  }
  return [...new Set(ids)];
}

function describe(v: unknown): string {
  if (typeof v === "string") return `the text ${JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}…` : v)}`;
  if (Array.isArray(v)) return "a list";
  if (v === null) return "null";
  return typeof v === "object" ? "an object" : `${typeof v} ${String(v)}`;
}
