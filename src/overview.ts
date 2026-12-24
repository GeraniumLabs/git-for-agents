/**
 * One overview per project per second, however many pages are open.
 *
 * overview() costs 180-450 ms of the project DO's single thread. Pages used to
 * ask for it themselves a second after each burst of events, so N open pages
 * meant N overviews per burst, and every other request waited behind them.
 * Now the coordinator computes it at most once a second and pushes the same
 * result to every page that subscribed; a page asking directly gets the copy
 * already computed, as long as no event has happened since.
 */

export const OVERVIEW_EVERY_MS = 1000;

export interface OverviewCoalescerDeps<T> {
  compute: () => T;
  /** The newest event seq: a copy computed before a later event is stale. */
  seq: () => number;
  now: () => number;
  /** Run fn once after ms (setTimeout in the DO, a fake clock in tests). */
  later: (fn: () => void, ms: number) => void;
  /** How many pages want the overview pushed. */
  subscribers: () => number;
  /** Send the overview to every subscribed page. */
  push: (overview: T) => void;
}

export class OverviewCoalescer<T> {
  private cached: { value: T; seq: number; at: number } | null = null;
  private scheduled = false;
  computed = 0;

  constructor(private deps: OverviewCoalescerDeps<T>) {}

  /** The overview, reusing the last copy if nothing happened since and it is under a second old. */
  get(): T {
    const now = this.deps.now();
    const seq = this.deps.seq();
    const c = this.cached;
    if (c && c.seq === seq && now - c.at < OVERVIEW_EVERY_MS) return c.value;
    const value = this.deps.compute();
    this.computed++;
    // compute() can emit (quiet tasks released), so key the copy by the seq after it.
    this.cached = { value, seq: this.deps.seq(), at: now };
    return value;
  }

  /**
   * Something happened: push a fresh overview to subscribers a second later,
   * once for however many events arrive in that second (pages did the same
   * wait themselves before).
   */
  changed() {
    if (this.scheduled || !this.deps.subscribers()) return;
    this.scheduled = true;
    this.deps.later(() => this.flush(), OVERVIEW_EVERY_MS);
  }

  private flush() {
    this.scheduled = false;
    // Computing for nobody is the waste this exists to stop.
    if (this.deps.subscribers()) this.deps.push(this.get());
  }
}
