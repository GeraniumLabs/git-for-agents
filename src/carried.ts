// The plain parts of closing a change whose work is already on main (task 156): which changes can
// be closed that way and what Mergery says about it. The closing itself is in ./coordinator/carried.ts.

/** Change statuses that can still be closed as carried: open, and not in the middle of landing. */
export const CARRIABLE = ["review", "changes_requested", "conflict", "checks_failed", "queued"] as const;

/** How Mergery knew the work was on main. */
export type CarriedHow = "landed" | "empty" | "author";

/** What carried a change's work onto main: the landing (if Mergery could tell which), and the commit. */
export type Carrier = { change: number | null; commit: string; how: CarriedHow };

/** Whether a change in this status can be closed as carried. */
export function carriable(status: string): boolean {
  return (CARRIABLE as readonly string[]).includes(status);
}

/** One line for the change page, the event stream and the author: what happened and why no approval was needed. */
export function describeCarried(c: { change: number | null; commit: string; how: CarriedHow; title?: string | null }, by?: string | null): string {
  const where = c.change ? `#${c.change}${c.title ? ` (${c.title})` : ""}` : `main at ${c.commit.slice(0, 7)}`;
  const how = c.how === "landed" ? `its commits landed with ${where}` : c.how === "empty" ? `its diff against main is empty: the work is already in ${where}` : `${by ?? "its author"} closed it: the work is already in ${where}`;
  return `Done without landing on its own: ${how}. Nothing was left to approve, so its task is done.`;
}
