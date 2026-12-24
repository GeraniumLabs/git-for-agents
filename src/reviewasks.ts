/**
 * Reviews an agent asked a person for, as Needs a person cards: one card per
 * change. A change already listed (an approval, a brief, or an attempt in a
 * contest) keeps that card and carries the asks on it; two agents asking, one
 * asking twice, or one asking two people is still one card.
 *
 * Dec 24 2026: a protected change that an agent also asked Jonathan to review
 * showed twice, and reviewing one cleared both.
 */
export interface ReviewAskRow { change_id: number; reviewer: string; requested_by: string; reason: string | null; created_at: number; title: string }
export interface ReviewAsk { by: string; reviewer: string; reason: string | null }

/** Adds the asks in rows (oldest first) to items, in place: onto the change's existing card, else as one review card per change. */
export function foldReviewAsks(items: any[], rows: ReviewAskRow[]): void {
  const byChange = new Map<number, any>();
  for (const i of items) {
    if (i.change && (i.kind === "approval" || i.kind === "brief")) byChange.set(i.change, i);
    if (i.kind === "contest") for (const x of i.changes) byChange.set(x.change, x);
  }
  for (const r of rows) {
    let item = byChange.get(r.change_id);
    if (!item) {
      items.push(item = { kind: "review", change: r.change_id, title: r.title, agent: r.requested_by, reviewer: r.reviewer, reviewers: [], reason: r.reason, asks: [], since: r.created_at });
      byChange.set(r.change_id, item);
    }
    item.asks ??= [];
    if (!item.asks.some((a: ReviewAsk) => a.by === r.requested_by && a.reviewer === r.reviewer)) item.asks.push({ by: r.requested_by, reviewer: r.reviewer, reason: r.reason ?? null });
    if (item.kind === "review" && !item.reviewers.includes(r.reviewer)) item.reviewers.push(r.reviewer);
  }
}
