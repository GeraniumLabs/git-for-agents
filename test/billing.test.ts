import { test } from "node:test";
import assert from "node:assert/strict";
import { PLANS, checkoutSession, forSale, form, metered, monthOf, planUpdate, projectLimits, signStripe, switchPlan, testMode, verifyStripe } from "../src/billing";

test("Stripe params are form-encoded with nested keys", () => {
  assert.equal(form({ mode: "subscription", line_items: { 0: { price: "p_1", quantity: 1 } }, skip: undefined }),
    "mode=subscription&line_items%5B0%5D%5Bprice%5D=p_1&line_items%5B0%5D%5Bquantity%5D=1");
});

test("a webhook is accepted only with a fresh, matching signature", async () => {
  const body = '{"type":"x"}', t = Math.floor(Date.now() / 1000);
  const v1 = await signStripe("whsec_a", t, body);
  assert.equal(await verifyStripe("whsec_a", `t=${t},v1=${v1}`, body), true);
  assert.equal(await verifyStripe("whsec_b", `t=${t},v1=${v1}`, body), false);
  assert.equal(await verifyStripe("whsec_a", `t=${t},v1=${v1}`, body + " "), false);
  assert.equal(await verifyStripe("whsec_a", `t=${t - 600},v1=${await signStripe("whsec_a", t - 600, body)}`, body), false);
  assert.equal(await verifyStripe("whsec_a", null, body), false);
});

test("checkout makes a person Pro; a subscription's status keeps or ends it", () => {
  assert.deepEqual(planUpdate({ type: "checkout.session.completed", created: 5, data: { object: { mode: "subscription", client_reference_id: "Mia", metadata: { app: "loom" }, customer: "cus_1", subscription: "sub_1" } } }),
    { login: "mia", plan: "pro", status: "active", customer: "cus_1", subscription: "sub_1", renews: null, at: 5 });
  const sub = (type: string, status: string) => planUpdate({ type, created: 6, data: { object: { id: "sub_1", status, customer: "cus_1", metadata: { app: "loom", login: "mia" }, current_period_end: 100 } } });
  assert.equal(sub("customer.subscription.updated", "past_due")!.plan, "pro");
  assert.equal(sub("customer.subscription.updated", "unpaid")!.plan, "free");
  assert.equal(sub("customer.subscription.deleted", "active")!.plan, "free");
  assert.equal(sub("customer.subscription.updated", "active")!.renews, 100_000);
  assert.equal(planUpdate({ type: "invoice.paid", data: { object: {} } }), null);
  // Other products on the same Stripe account send their events too.
  assert.equal(planUpdate({ type: "checkout.session.completed", data: { object: { mode: "subscription", client_reference_id: "uid123", customer: "cus_9" } } }), null);
  assert.equal(planUpdate({ type: "customer.subscription.updated", data: { object: { id: "sub_9", status: "active", metadata: { login: "mia", app: "lifesheet" } } } }), null);
});

test("a project's limits come from its plan only when the server takes payments", () => {
  const paid = { STRIPE_SECRET_KEY: "sk", STRIPE_WEBHOOK_SECRET: "wh" } as any;
  const { name: _n, price: _p, ...free } = PLANS.free;
  assert.deepEqual(projectLimits(paid, "free"), free);
  assert.equal(projectLimits(paid, "pro").checkMinutes, 0, "plans have no per-project daily cap");
  assert.equal(projectLimits(paid, "pro").checkMinutesMonth, 2000);
  assert.equal(projectLimits(paid, "free").checkMinutesMonth, 200);
  assert.equal(projectLimits(paid, "pro").reviewsMonth, 1000);
  assert.equal(projectLimits(paid, "swarm").checkMinutesMonth, 20000);
  assert.equal(projectLimits(paid, "unlimited").checkMinutesMonth, 0);
  assert.equal(projectLimits(paid, "unlimited").agents, 0);
  assert.equal(projectLimits(paid, null).agents, 300, "projects from before plans keep the server's limits");
  assert.equal(projectLimits({ LOOM_MAX_AGENTS: "7" } as any, "free").agents, 7, "no Stripe, no plans");
});

test("a real subscription event from the Stripe sandbox (API 2026-08-26) reads as Pro, with its renewal date from the item", async () => {
  const { readFileSync } = await import("node:fs");
  const event = JSON.parse(readFileSync(new URL("./fixtures/stripe-subscription-created.json", import.meta.url), "utf8"));
  assert.deepEqual(planUpdate(event), { login: "sandboxtester", plan: "pro", status: "active", customer: "cus_VSS50pRCKHimXQ", subscription: "sub_1URXBsCHuPUumNxypXtj3wOr", renews: 1794920304000, at: 1792241906 });
  const canceled = { ...event, type: "customer.subscription.deleted", created: 1792241928, data: { object: { ...event.data.object, status: "canceled" } } };
  assert.equal(planUpdate(canceled)!.plan, "free");
});

test("only a test or sandbox key counts as test mode", () => {
  assert.equal(testMode({ STRIPE_SECRET_KEY: "sk_test_x" } as any), true);
  assert.equal(testMode({ STRIPE_SECRET_KEY: "rk_test_x" } as any), true);
  assert.equal(testMode({ STRIPE_SECRET_KEY: "rk_live_x" } as any), false);
  assert.equal(testMode({} as any), false);
});

test("checkout starts fresh when a saved customer is from the other Stripe mode", async () => {
  const seen: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_u: string, init: RequestInit) => {
    const body = String(init.body);
    seen.push(body);
    return body.includes("customer=cus_sandbox")
      ? new Response(JSON.stringify({ error: { message: "No such customer: 'cus_sandbox'" } }), { status: 400 })
      : new Response(JSON.stringify({ url: "https://checkout.stripe.com/c/pay/cs_live_1" }), { status: 200 });
  }) as typeof fetch;
  try {
    const env = { STRIPE_SECRET_KEY: "sk_live_x", STRIPE_PRICE_ID: "price_1" } as any;
    assert.equal(await checkoutSession(env, "mia", "mia", "cus_sandbox", "https://mergery.dev", "/"), "https://checkout.stripe.com/c/pay/cs_live_1");
    assert.equal(seen.length, 2);
    assert.ok(!seen[1].includes("customer="));
  } finally {
    globalThis.fetch = real;
  }
});

test("plans pool usage by month; only paying servers meter, and owners never", () => {
  const paid = { STRIPE_SECRET_KEY: "sk", STRIPE_WEBHOOK_SECRET: "wh" } as any;
  assert.equal(metered(paid, "pro"), true);
  assert.equal(metered(paid, "swarm"), true);
  assert.equal(metered(paid, "unlimited"), false);
  assert.equal(metered(paid, null), false);
  assert.equal(metered({} as any, "pro"), false);
  assert.equal(PLANS.pro.price, "$10 a month");
  assert.equal(PLANS.pro.launch, true);
  const m = monthOf(Date.UTC(2026, 11, 31, 23, 59));
  assert.equal(m.month, "2026-12");
  assert.equal(new Date(m.resets).toISOString(), "2027-01-01T00:00:00.000Z");
});

test("a subscription says which paid plan it is; old ones without a plan are Pro", () => {
  const ev = (metadata: any) => planUpdate({ type: "customer.subscription.updated", created: 1, data: { object: { id: "sub_1", status: "active", metadata: { app: "loom", login: "mia", ...metadata } } } })!.plan;
  assert.equal(ev({}), "pro");
  assert.equal(ev({ plan: "swarm" }), "swarm");
  assert.equal(ev({ plan: "pro" }), "pro");
  assert.equal(planUpdate({ type: "checkout.session.completed", created: 1, data: { object: { mode: "subscription", customer: "c", subscription: "s", metadata: { app: "loom", login: "mia", plan: "swarm" } } } })!.plan, "swarm");
  assert.equal(planUpdate({ type: "customer.subscription.deleted", created: 1, data: { object: { id: "sub_1", status: "canceled", metadata: { app: "loom", login: "mia", plan: "swarm" } } } })!.plan, "free");
});

test("Swarm is for sale only with its own Stripe price, or in test mode; Pro carries its launch date", async () => {
  assert.equal(forSale({ STRIPE_SECRET_KEY: "sk_live_x" } as any, "swarm"), false);
  assert.equal(forSale({ STRIPE_SECRET_KEY: "sk_live_x", STRIPE_SWARM_PRICE_ID: "price_s" } as any, "swarm"), true);
  assert.equal(forSale({ STRIPE_SECRET_KEY: "sk_test_x" } as any, "swarm"), true);
  assert.equal(forSale({ STRIPE_SECRET_KEY: "sk_live_x" } as any, "pro"), true);
  await assert.rejects(checkoutSession({ STRIPE_SECRET_KEY: "sk_live_x" } as any, "mia", "mia", null, "https://x", "/", "swarm"), /isn't for sale/);
  const seen: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string, init: RequestInit) => {
    seen.push(`${init.method} ${u} ${decodeURIComponent(String(init.body ?? ""))}`);
    if (String(u).includes("/subscriptions/sub_1") && init.method === "GET") return new Response(JSON.stringify({ items: { data: [{ id: "si_1" }] }, metadata: { app: "loom", login: "mia", plan: "pro" } }));
    return new Response(JSON.stringify({ url: "https://checkout.stripe.com/c/pay/cs_test_1" }));
  }) as typeof fetch;
  try {
    await checkoutSession({ STRIPE_SECRET_KEY: "sk_test_x" } as any, "mia", "mia", null, "https://x", "/", "swarm");
    assert.match(seen[0], /unit_amount\]=3900/);
    assert.match(seen[0], /metadata\[plan\]=swarm/);
    await checkoutSession({ STRIPE_SECRET_KEY: "sk_test_x" } as any, "mia", "mia", null, "https://x", "/");
    assert.match(seen[1], /unit_amount\]=1000/);
    assert.match(seen[1], /launch_price_until\]=\d{4}-\d{2}-\d{2}/);
    await switchPlan({ STRIPE_SECRET_KEY: "sk_test_x", STRIPE_SWARM_PRICE_ID: "price_s" } as any, "sub_1", "swarm");
    assert.match(seen[3], /^POST .*subscriptions\/sub_1 .*items\[0\]\[id\]=si_1&items\[0\]\[price\]=price_s.*metadata\[plan\]=swarm/);
    await assert.rejects(switchPlan({ STRIPE_SECRET_KEY: "sk_test_x" } as any, "sub_1", "swarm"), /no Stripe price/);
  } finally {
    globalThis.fetch = real;
  }
});
