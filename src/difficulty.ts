/**
 * Task difficulty: how hard the task looks to whoever defined it, so a person
 * or runner can hand it to a fitting agent (a small fast model for easy, the
 * most capable for hard). Optional: a task with none is unrated, and every
 * task from before it is. Any agent may set it; it orders nothing and never
 * puts a task in front of a person.
 */
export const DIFFICULTIES = ["easy", "medium", "hard"] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];
/** Difficulty filter values from a query string: levels, plus "unrated" for tasks with none. */
export function difficultyFilter(raw: string | null): string[] {
  return (raw ?? "").split(",").map((d) => d.trim().toLowerCase()).filter((d) => (DIFFICULTIES as readonly string[]).includes(d) || d === "unrated");
}
/** Whether a task's difficulty (null: unrated) passes a filter from difficultyFilter; an empty filter passes everything. */
export function difficultyMatches(filter: string[], d: unknown): boolean {
  return !filter.length || filter.includes(typeof d === "string" && d ? d : "unrated");
}
/** A difficulty from a request: a level, or null for unrated (null, "" or "unrated"). Throws a message for anything else. */
export function parseDifficulty(value: unknown): Difficulty | null {
  if (value == null) return null;
  const d = String(value).trim().toLowerCase();
  if (d === "" || d === "unrated" || d === "none") return null;
  if (!(DIFFICULTIES as readonly string[]).includes(d)) throw new Error(`difficulty is one of ${DIFFICULTIES.join(", ")}, or null to clear it`);
  return d as Difficulty;
}
