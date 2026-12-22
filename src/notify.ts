// How a person hears that something on a project needs them, beyond the dashboard: which kinds of
// "Needs a person" item email them, and whether as they come (at most every 10 minutes) or once a day.

/** The kinds of item a person can choose to be emailed about, and the attention kinds each covers. */
export const EMAIL_KINDS: readonly (readonly [string, string, readonly string[]])[] = [
  ["questions", "Questions and disputes", ["question", "dispute"]],
  ["approvals", "Changes waiting for a person's approval, and contests to pick", ["approval", "brief", "contest"]],
  ["reviews", "Reviews and deliverables asked of you", ["review", "deliverable"]],
  ["tasks", "Tasks assigned to you", ["task"]],
  ["stuck", "Stuck work", ["stuck"]],
];
export const EMAIL_KIND_KEYS = EMAIL_KINDS.map(([k]) => k);

/** At most one digest email a day. */
export const DIGEST_GAP = 24 * 60 * 60_000;

/** kinds as sent: a list of EMAIL_KIND_KEYS, or null for all of them. Every kind is stored as null, so new kinds are on. */
export function parseEmailKinds(x: unknown): string[] | null {
  if (x == null) return null;
  if (!Array.isArray(x)) throw new Error(`kinds is a list of ${EMAIL_KIND_KEYS.join(", ")}`);
  const bad = x.filter((k) => !EMAIL_KIND_KEYS.includes(k));
  if (bad.length) throw new Error(`unknown kinds ${bad.join(", ")}: use ${EMAIL_KIND_KEYS.join(", ")}`);
  const kinds = EMAIL_KIND_KEYS.filter((k) => x.includes(k));
  return kinds.length === EMAIL_KIND_KEYS.length ? null : kinds;
}

/** Whether a person who chose kinds (null = all) wants email about an item of this attention kind. Kinds no choice covers always go. */
export function wantsEmail(kinds: string[] | null, itemKind: string): boolean {
  if (!kinds) return true;
  const group = EMAIL_KINDS.find(([, , covers]) => covers.includes(itemKind));
  return !group || kinds.includes(group[0]);
}
