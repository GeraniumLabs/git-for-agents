/**
 * Tags and releases: an owner marks a version of main with a name like v1.2.0 and notes. The notes can start from a
 * draft of what landed since the last tag: the changes, and the decisions people recorded on them.
 */

/** A tag name: letters, digits, dots, dashes and underscores, starting with a letter or digit, like git allows. */
export const TAG_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_TAG_NOTES = 20_000;

export function validTagName(raw: unknown): string | null {
  const name = String(raw ?? "").trim();
  if (!TAG_NAME.test(name) || name.endsWith(".") || name.includes("..") || /\.lock$/i.test(name)) return null;
  return name;
}

export interface LandedChange { id: number; title: string; taskId: number | null; version: number }
export interface LandedDecision { id: number; decision: string; question?: string | null; changeId?: number | null; taskId?: number | null }

/**
 * Release notes in markdown from what landed: one line per change, newest first, then the decisions recorded on those
 * changes or their tasks. Empty sections are left out.
 */
export function draftNotes(changes: LandedChange[], decisions: LandedDecision[]): string {
  if (!changes.length) return "";
  const lines = [...changes].sort((a, b) => b.version - a.version || b.id - a.id)
    .map((c) => `- ${oneLine(c.title)} (#${c.id}${c.taskId ? `, task #${c.taskId}` : ""})`);
  const out = ["## Changes", ...lines];
  if (decisions.length) {
    out.push("", "## Decisions");
    for (const d of decisions) out.push(`- ${oneLine(d.decision)}${d.question ? ` (asked: ${oneLine(d.question)})` : ""}`);
  }
  return out.join("\n");
}

const oneLine = (s: string) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
