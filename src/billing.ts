// Plans, and paying for one with Stripe. Anyone signed in gets the free plan;
// Mergery Pro and Mergery Swarm lift its limits. Plans charge for hosting
// (projects, private projects, and monthly pools of check minutes, reviews by
// Mergery's review agent and landed changes, shared by an account's projects),
// never for agents: more agents is the point. A plan belongs to a person (their GitHub login),
// and a project takes the plan of the person who created it. Without Stripe
// configured there are no plans: the LOOM_* limits apply to everyone.
//
// Stripe is called over its REST API (form-encoded), so the Worker needs no
// SDK. Its webhooks are verified with the endpoint's signing secret.

import type { Env } from "./env";

export type PlanName = "free" | "pro" | "swarm";

/**
 * Mergery's mark on its Checkout sessions and subscriptions. A Stripe account
 * can sell other things too, and its webhooks then carry their events as
 * well; Mergery acts only on events that carry this.
 */
export const APP = "loom";
/** A project's plan: its creator's, or "unlimited" for the server's owners and the admin. */
export type ProjectPlan = PlanName | "unlimited";

export interface Limits {
  /** Projects one person may own. */
  projects: number;
  /** How many of those may be private. */
  privateProjects: number;
  /** Agents one project may hold. */
  agents: number;
  /** Minutes of checks one project may run a day (UTC). Servers without plans use it; plans pool minutes by month instead. */
  checkMinutes: number;
  /** Minutes of checks all of an account's projects may run in a calendar month (UTC), together. */
  checkMinutesMonth: number;
  /** Reviews (and eval scores) by Mergery's own review agent on Mergery's model, a month, for the account. A project's own Anthropic key doesn't count. */
  reviewsMonth: number;
  /** Changes landed on main a month, for the account: fair use, warned at 80%. */
  changesMonth: number;
}

/** What a plan is sold as. */
export interface Plan extends Limits {
  name: string;
  price: string;
  /** Launch pricing: kept for 12 months by whoever subscribes while it's offered. */
  launch?: boolean;
}

/** The monthly meters, by the name the registry keeps them under. */
export type Meter = "checks" | "reviews" | "changes";
export const METER_CAP: Record<Meter, keyof Limits> = { checks: "checkMinutesMonth", reviews: "reviewsMonth", changes: "changesMonth" };

export const PLANS: Record<PlanName, Plan> = {
  // 0 is no limit, as everywhere here.
  free: { name: "Free", price: "$0", projects: 3, privateProjects: 1, agents: 0, checkMinutes: 0, checkMinutesMonth: 200, reviewsMonth: 100, changesMonth: 500 },
  pro: { name: "Mergery Pro", price: "$10 a month", launch: true, projects: 25, privateProjects: 0, agents: 0, checkMinutes: 0, checkMinutesMonth: 2000, reviewsMonth: 1000, changesMonth: 3000 },
  swarm: { name: "Mergery Swarm", price: "$39 a month", projects: 50, privateProjects: 0, agents: 0, checkMinutes: 0, checkMinutesMonth: 20000, reviewsMonth: 10000, changesMonth: 20000 },
};

/** A paid plan someone can subscribe to, in the order they're offered. */
export const PAID_PLANS = ["pro", "swarm"] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];

/** A check minute on the larger machine (standard: 4 GiB, 1/2 vCPU) counts as this many against the month's pool; it costs about that much more. */
export const STANDARD_CHECK_WEIGHT = 3;

/** The month a meter counts in, and when the next one starts (UTC). */
export function monthOf(now = Date.now()): { month: string; resets: number } {
  const d = new Date(now);
  return { month: d.toISOString().slice(0, 7), resets: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) };
}

/** The limits when the server takes no payments: LOOM_* settings, 0 meaning no limit. */
export function serverLimits(env: Env): Limits {
  const n = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));
  return { projects: n(env.LOOM_PROJECTS_PER_PERSON, 5), privateProjects: 0, agents: n(env.LOOM_MAX_AGENTS, 300), checkMinutes: n(env.LOOM_CHECK_MINUTES_PER_DAY, 120), checkMinutesMonth: 0, reviewsMonth: 0, changesMonth: 0 };
}

const NO_LIMITS: Limits = { projects: 0, privateProjects: 0, agents: 0, checkMinutes: 0, checkMinutesMonth: 0, reviewsMonth: 0, changesMonth: 0 };

/** A project's limits: from its plan when the server takes payments, else the server's. Projects made before plans keep the server's. */
export function projectLimits(env: Env, plan: string | null): Limits {
  if (!billingOn(env) || !plan) return serverLimits(env);
  if (plan === "unlimited") return NO_LIMITS;
  const { name: _n, price: _p, launch: _l, ...limits } = PLANS[plan as PlanName] ?? PLANS.free;
  return limits;
}

/** Whether a project's usage is metered against its account's monthly pool. */
export const metered = (env: Env, plan: string | null): plan is PlanName => billingOn(env) && !!plan && plan in PLANS;

/** The Stripe price for a paid plan, if one is set: Pro's STRIPE_PRICE_ID, Swarm's STRIPE_SWARM_PRICE_ID. */
export function priceId(env: Env, plan: PaidPlan): string | undefined {
  return plan === "swarm" ? env.STRIPE_SWARM_PRICE_ID : env.STRIPE_PRICE_ID;
}

/**
 * Whether a plan can be bought here. Pro always can (an inline $10 price when
 * no price is set). Swarm needs its own Stripe price, made by a person in the
 * Stripe dashboard, except in test mode where an inline price is harmless.
 */
export function forSale(env: Env, plan: PaidPlan): boolean {
  return plan === "pro" || !!env.STRIPE_SWARM_PRICE_ID || testMode(env);
}

export const billingOn = (env: Env) => !!(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET);

/** A Stripe test or sandbox key: no real money moves, so owners may try Checkout too. */
export const testMode = (env: Env) => /^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY ?? "");

/** A plan as the registry keeps it, under a person's login or an org's org:<slug>. */
export interface PlanRow {
  login: string;
  plan: PlanName;
  status: string | null;
  customer: string | null;
  subscription: string | null;
  renews: number | null;
}

/** Subscription statuses that keep Pro. past_due keeps it while Stripe retries the card. */
export const PAID = new Set(["active", "trialing", "past_due"]);

/** Form-encode nested params the way Stripe expects: a[b][0]=c. */
export function form(params: Record<string, unknown>, prefix = ""): string {
  const out: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") out.push(form(v as Record<string, unknown>, key));
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out.filter(Boolean).join("&");
}

export async function stripe<T = any>(env: Env, method: "GET" | "POST", path: string, params: Record<string, unknown> = {}): Promise<T> {
  const base = env.STRIPE_API_URL ?? "https://api.stripe.com";
  const body = form(params);
  const res = await fetch(`${base}/v1/${path}${method === "GET" && body ? `?${body}` : ""}`, {
    method,
    headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "content-type": "application/x-www-form-urlencoded", "stripe-version": "2024-06-20" },
    body: method === "POST" ? body : undefined,
  });
  const data = await res.json<any>().catch(() => ({}));
  if (!res.ok) throw new Error(`Stripe: ${data?.error?.message ?? `HTTP ${res.status}`}`);
  return data as T;
}

/**
 * A Checkout page for a paid plan. The account rides along so the webhook knows
 * whose plan it is: the person's login, or org:<slug> for an organization.
 */
export async function checkoutSession(env: Env, login: string, account: string, customer: string | null, origin: string, back: string, plan: PaidPlan = "pro"): Promise<string> {
  const id = priceId(env, plan);
  if (!id && !forSale(env, plan)) throw new Error(`${PLANS[plan].name} isn't for sale on this server yet`);
  const cents = Math.round(Number(PLANS[plan].price.replace(/[^0-9.]/g, "")) * 100);
  const price = id
    ? { price: id, quantity: 1 }
    : { price_data: { currency: "usd", unit_amount: cents, recurring: { interval: "month" }, product_data: { name: PLANS[plan].name } }, quantity: 1 };
  const meta = { app: APP, login, account, plan, ...(PLANS[plan].launch ? { launch_price_until: new Date(Date.now() + 365 * 86400_000).toISOString().slice(0, 10) } : {}) };
  const open = (customer: string | null) => stripe<{ url: string }>(env, "POST", "checkout/sessions", {
    mode: "subscription",
    line_items: { 0: price },
    client_reference_id: login,
    ...(customer ? { customer } : {}),
    metadata: meta,
    subscription_data: { metadata: meta },
    allow_promotion_codes: "true",
    success_url: `${origin}${back}${back.includes("?") ? "&" : "?"}billing=done`,
    cancel_url: `${origin}${back}`,
  });
  // A customer saved while billing ran on a sandbox key doesn't exist under a
  // live key (and the other way round), so start fresh rather than fail.
  const s = await open(customer).catch((e: Error) => {
    if (customer && /no such customer/i.test(e.message)) return open(null);
    throw e;
  });
  return s.url;
}

/**
 * Move an existing subscription to another paid plan: its one item takes the
 * new price, prorated, and its metadata says which plan, so the webhook that
 * follows sets the plan. Needs a Stripe price for the target plan.
 */
export async function switchPlan(env: Env, subscription: string, plan: PaidPlan): Promise<void> {
  const id = priceId(env, plan);
  if (!id) throw new Error(`${PLANS[plan].name} has no Stripe price on this server yet`);
  const sub = await stripe<{ items: { data: { id: string }[] }; metadata?: Record<string, string> }>(env, "GET", `subscriptions/${subscription}`);
  const item = sub.items?.data?.[0]?.id;
  if (!item) throw new Error("that subscription has no item to change");
  await stripe(env, "POST", `subscriptions/${subscription}`, {
    items: { 0: { id: item, price: id } },
    proration_behavior: "create_prorations",
    metadata: { ...(sub.metadata ?? {}), plan },
  });
}

/** Stripe's own page for changing the card, seeing invoices or cancelling. */
export async function portalSession(env: Env, customer: string, returnUrl: string): Promise<string> {
  return (await stripe<{ url: string }>(env, "POST", "billing_portal/sessions", { customer, return_url: returnUrl, configuration: env.STRIPE_PORTAL_CONFIGURATION })).url;
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

export async function signStripe(secret: string, t: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)));
}

/** Check a Stripe-Signature header (t=…,v1=…) against the body, within five minutes. */
export async function verifyStripe(secret: string, header: string | null, body: string, now = Date.now()): Promise<boolean> {
  if (!header) return false;
  const parts = header.split(",").map((p) => p.split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || !sigs.length || Math.abs(now / 1000 - t) > 300) return false;
  const want = await signStripe(secret, t, body);
  // Constant-time compare.
  return sigs.some((s) => s.length === want.length && [...s].reduce((d, c, i) => d | (c.charCodeAt(0) ^ want.charCodeAt(i)), 0) === 0);
}

/** When the subscription renews. Newer API versions keep the period on each item, not the subscription. */
function periodEnd(o: any): number | null {
  const t = o.current_period_end ?? o.items?.data?.[0]?.current_period_end;
  return typeof t === "number" ? t * 1000 : null;
}

/** Which paid plan a subscription is for: its metadata says, and subscriptions from before Swarm are Pro. */
function paidPlanOf(metadata: any): PaidPlan {
  return metadata?.plan === "swarm" ? "swarm" : "pro";
}

/**
 * What a webhook event means for a person's plan, or null for events Mergery
 * ignores. Checkout completing makes them Pro; a subscription changing or
 * ending sets the plan from its status.
 */
export function planUpdate(event: any): (PlanRow & { at: number }) | null {
  const o = event?.data?.object ?? {};
  if (event?.type === "checkout.session.completed" && o.mode === "subscription") {
    if (o.metadata?.app !== APP) return null;
    const login = String(o.metadata?.account ?? o.metadata?.login ?? o.client_reference_id ?? "").toLowerCase();
    if (!login) return null;
    return { login, plan: paidPlanOf(o.metadata), status: "active", customer: o.customer ?? null, subscription: o.subscription ?? null, renews: null, at: Number(event.created ?? 0) };
  }
  if (["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"].includes(event?.type)) {
    if (o.metadata?.app !== APP) return null;
    const login = String(o.metadata?.account ?? o.metadata?.login ?? "").toLowerCase();
    if (!login) return null;
    const status = event.type === "customer.subscription.deleted" ? "canceled" : String(o.status ?? "");
    return { login, plan: PAID.has(status) ? paidPlanOf(o.metadata) : "free", status, customer: o.customer ?? null, subscription: o.id ?? null, renews: periodEnd(o), at: Number(event.created ?? 0) };
  }
  return null;
}
