import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getSupabaseEnv } from "@/lib/supabase-env";

/**
 * Product ID → allowed plan mapping. Only these three IDs can be checked out.
 * You can override any of them via env vars if you rotate products later.
 */
const PRODUCTS = {
  monthly: process.env.STRIPE_PRODUCT_MONTHLY || "prod_Utxzd5M6UprKK7",
  yearly: process.env.STRIPE_PRODUCT_YEARLY || "prod_Uty0Tc2FH7MNvS",
  lifetime: process.env.STRIPE_PRODUCT_LIFETIME || "prod_Uty0eeyWTMPqOS",
} as const;

type Plan = keyof typeof PRODUCTS;

const PLAN_MODE: Record<Plan, "subscription" | "payment"> = {
  monthly: "subscription",
  yearly: "subscription",
  lifetime: "payment",
};

/**
 * Strict allowlist of origins permitted as Stripe checkout redirect targets.
 * The client passes `window.location.origin`, so every environment the app is
 * served from must be listed here explicitly. Never use wildcard matching —
 * an unlisted origin must be rejected to prevent open-redirect abuse.
 */
const ALLOWED_ORIGINS: ReadonlySet<string> = new Set([
  "https://www.focushourglass.com",
  "https://focushourglass.com",
  "https://focushourglass.lovable.app",
  "https://id-preview--c58e05b9-28c8-4b4a-9943-bced0d439556.lovable.app",
  // Local development
  "http://localhost:8080",
  "http://localhost:3000",
]);

async function stripeFetch(
  path: string,
  init: { method?: string; body?: URLSearchParams } = {},
) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    console.error("[stripe] STRIPE_SECRET_KEY is not set");
    throw new Error("Stripe is not configured");
  }
  const res = await fetch(`https://api.stripe.com/v1${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: init.body,
  });
  const json = (await res.json()) as { error?: { message?: string } } & Record<string, unknown>;
  if (!res.ok) {
    console.error("[stripe] API error", res.status, json?.error);
    throw new Error(json?.error?.message || `Stripe API error ${res.status}`);
  }
  return json;
}

async function resolveActivePriceId(productId: string): Promise<string> {
  const params = new URLSearchParams({
    product: productId,
    active: "true",
    limit: "1",
  });
  const list = (await stripeFetch(`/prices?${params.toString()}`)) as {
    data?: Array<{ id: string }>;
  };
  const priceId = list.data?.[0]?.id;
  if (!priceId) {
    throw new Error(`No active price found for product ${productId}`);
  }
  return priceId;
}

async function verifySupabaseUser(accessToken: string): Promise<{
  id: string;
  email: string | null;
}> {
  const url = getSupabaseEnv().url;
  const anon = getSupabaseEnv().anonKey;
  if (!url || !anon) {
    console.error("[stripe] SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY missing on server");
    throw new Error("Server auth not configured");
  }
  const res = await fetch(`${url}/auth/v1/user`, {
    headers: {
      apikey: anon,
      Authorization: `Bearer ${accessToken}`,
    },
  });
  if (!res.ok) {
    console.error("[stripe] failed to verify user", res.status);
    throw new Error("Not authenticated");
  }
  const user = (await res.json()) as { id: string; email?: string | null };
  return { id: user.id, email: user.email ?? null };
}

export const createCheckoutSession = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      plan: z.enum(["monthly", "yearly", "lifetime"]),
      accessToken: z.string().min(10),
      origin: z.string().url(),
      /** Free-trial length in days for subscription plans (7 or 14). */
      trialDays: z.number().int().min(1).max(30).optional(),
    }),
  )
  .handler(async ({ data }) => {
    console.log("[stripe] createCheckoutSession start", {
      plan: data.plan,
      trialDays: data.trialDays,
    });

    // Open-redirect hardening: reject any origin not on the explicit allowlist
    // BEFORE it is used to build Stripe success/cancel URLs.
    if (!ALLOWED_ORIGINS.has(data.origin)) {
      console.error("[stripe] rejected origin", data.origin);
      throw new Error("Invalid origin");
    }

    const user = await verifySupabaseUser(data.accessToken);
    const productId = PRODUCTS[data.plan as Plan];
    const priceId = await resolveActivePriceId(productId);
    const mode = PLAN_MODE[data.plan as Plan];

    const body = new URLSearchParams();
    body.set("mode", mode);
    body.set("line_items[0][price]", priceId);
    body.set("line_items[0][quantity]", "1");
    body.set("success_url", `${data.origin}/?checkout=success`);
    body.set("cancel_url", `${data.origin}/?checkout=cancel`);
    body.set("client_reference_id", user.id);
    body.set("metadata[user_id]", user.id);
    body.set("metadata[plan]", data.plan);
    if (mode === "subscription") {
      body.set("subscription_data[metadata][user_id]", user.id);
      body.set("subscription_data[metadata][plan]", data.plan);
      // Without this the customer is charged immediately on day 0.
      const trialDays = data.trialDays ?? 7;
      body.set("subscription_data[trial_period_days]", String(trialDays));
      // Mirrored into metadata so the webhook can compute `trial_ends_at`
      // even before Stripe sends the subscription object.
      body.set("metadata[trial_days]", String(trialDays));
      body.set("subscription_data[metadata][trial_days]", String(trialDays));
      // If no payment method survives the trial, cancel instead of charging.
      body.set(
        "subscription_data[trial_settings][end_behavior][missing_payment_method]",
        "cancel",
      );
    }

    if (user.email) body.set("customer_email", user.email);
    body.set("allow_promotion_codes", "true");

    const session = (await stripeFetch("/checkout/sessions", {
      method: "POST",
      body,
    })) as { id: string; url: string };

    console.log("[stripe] session created", session.id);
    return { url: session.url };
  });

type StripeSub = {
  id: string;
  status: string;
  cancel_at_period_end?: boolean;
  current_period_end?: number;
  trial_end?: number;
  created?: number;
  start_date?: number;
};

/**
 * Resolve the Stripe customer id for a Supabase user via `profiles`, falling
 * back to an email lookup in Stripe. The Search API is intentionally NOT used
 * ("Queries cannot have a mix of AND and OR").
 */
async function resolveCustomerId(user: {
  id: string;
  email: string | null;
}): Promise<string | null> {
  const url = getSupabaseEnv().url;
  const anon = getSupabaseEnv().anonKey;
  const service = getSupabaseEnv().serviceKey;
  if (url && anon) {
    try {
      const key = service || anon;
      const res = await fetch(
        `${url}/rest/v1/profiles?select=stripe_customer_id&user_id=eq.${user.id}&limit=1`,
        { headers: { apikey: key, Authorization: `Bearer ${key}` } },
      );
      if (res.ok) {
        const rows = (await res.json()) as Array<{ stripe_customer_id?: string | null }>;
        const cid = rows?.[0]?.stripe_customer_id;
        if (cid) return cid;
      } else {
        console.error("[stripe] profiles lookup failed", res.status);
      }
    } catch (err) {
      console.error("[stripe] profiles lookup error", err);
    }
  }
  if (user.email) {
    const params = new URLSearchParams({ email: user.email, limit: "1" });
    const list = (await stripeFetch(`/customers?${params.toString()}`)) as {
      data?: Array<{ id: string }>;
    };
    return list.data?.[0]?.id ?? null;
  }
  return null;
}

/** List subscriptions for the user and filter in code (no Search API). */
async function listUserSubscriptions(user: {
  id: string;
  email: string | null;
}): Promise<StripeSub[]> {
  const customerId = await resolveCustomerId(user);
  if (!customerId) return [];
  const params = new URLSearchParams({
    customer: customerId,
    status: "all",
    limit: "5",
  });
  const res = (await stripeFetch(`/subscriptions?${params.toString()}`)) as {
    data?: StripeSub[];
  };
  return res.data ?? [];
}

function activeOrTrialing(subs: StripeSub[]): StripeSub | undefined {
  return subs.find((s) => s.status === "active" || s.status === "trialing");
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Look up whether the user currently has an active Stripe subscription.
 */
export const findActiveSubscription = createServerFn({ method: "POST" })
  .inputValidator(z.object({ accessToken: z.string().min(10) }))
  .handler(async ({ data }) => {
    try {
      const user = await verifySupabaseUser(data.accessToken);
      const sub = activeOrTrialing(await listUserSubscriptions(user));
      if (!sub) return { subscription: null, error: null as string | null };
      return {
        subscription: {
          id: sub.id,
          status: sub.status,
          cancel_at_period_end: Boolean(sub.cancel_at_period_end),
          current_period_end: sub.current_period_end ?? null,
          trial_end: sub.trial_end ?? null,
          created: sub.created ?? sub.start_date ?? null,
        },
        error: null as string | null,
      };
    } catch (err) {
      console.error("[stripe] findActiveSubscription failed", err);
      return { subscription: null, error: errMessage(err) };
    }
  });

/**
 * Retention: push the user's free-trial end date out by N days (default 7).
 */
export const extendUserTrial = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      accessToken: z.string().min(10),
      days: z.number().int().min(1).max(30).optional(),
    }),
  )
  .handler(async ({ data }) => {
    const days = data.days ?? 7;
    try {
      const user = await verifySupabaseUser(data.accessToken);
      const sub = (await listUserSubscriptions(user)).find(
        (s) => s.status === "trialing",
      );
      if (!sub) {
        // No Stripe trial (e.g. app-granted trial) — caller extends locally.
        return { ok: true as const, stripe: false, trialEndsAt: null, error: null as string | null };
      }
      const base = sub.trial_end ? sub.trial_end * 1000 : Date.now();
      const next = Math.floor(Math.max(base, Date.now()) / 1000) + days * 86400;
      const body = new URLSearchParams();
      body.set("trial_end", String(next));
      body.set("proration_behavior", "none");
      const updated = (await stripeFetch(`/subscriptions/${sub.id}`, {
        method: "POST",
        body,
      })) as { trial_end?: number };
      const endUnix = updated.trial_end ?? next;
      console.log("[stripe] trial extended", sub.id, endUnix);
      return {
        ok: true as const,
        stripe: true,
        trialEndsAt: new Date(endUnix * 1000).toISOString(),
        error: null as string | null,
      };
    } catch (err) {
      console.error("[stripe] extendUserTrial failed", err);
      return { ok: false as const, stripe: false, trialEndsAt: null, error: errMessage(err) };
    }
  });

/**
 * Cancel the user's active Stripe subscription at period end so they keep
 * access until the paid term expires. Idempotent.
 */
export const cancelUserSubscription = createServerFn({ method: "POST" })
  .inputValidator(z.object({ accessToken: z.string().min(10) }))
  .handler(async ({ data }) => {
    try {
      const user = await verifySupabaseUser(data.accessToken);
      const sub = activeOrTrialing(await listUserSubscriptions(user));
      if (!sub) {
        return {
          ok: false as const,
          error: "No active subscription found for this account.",
          subscriptionId: null,
          status: null,
          trial_end: null,
          current_period_end: null,
        };
      }
      const body = new URLSearchParams();
      body.set("cancel_at_period_end", "true");
      const updated = (await stripeFetch(`/subscriptions/${sub.id}`, {
        method: "POST",
        body,
      })) as { status?: string; trial_end?: number; current_period_end?: number };
      console.log("[stripe] scheduled cancellation for", sub.id, updated.status);
      return {
        ok: true as const,
        error: null as string | null,
        subscriptionId: sub.id,
        status: updated.status ?? sub.status ?? null,
        trial_end: updated.trial_end ?? sub.trial_end ?? null,
        current_period_end: updated.current_period_end ?? sub.current_period_end ?? null,
      };
    } catch (err) {
      console.error("[stripe] cancelUserSubscription failed", err);
      return {
        ok: false as const,
        error: errMessage(err),
        subscriptionId: null,
        status: null,
        trial_end: null,
        current_period_end: null,
      };
    }
  });


