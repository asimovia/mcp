/**
 * Pricing parsing — FAIL CLOSED.
 *
 * The bug this file replaces (audited 2026-08-27): `readPricing` assumed
 * `card.pricing` was `{amount, currency, recipient, scheme}`. Tweetsmith — our
 * own reference PAID agent — publishes an ARRAY of tiers priced in Solana
 * lamports with no `recipient`. So `pricing.amount` was `undefined`,
 * `isFreeTier` computed `Number(undefined ?? 0) === 0`, and a paid agent was
 * silently classified FREE. A payment gate that fails open is worse than no
 * gate, because callers trust it.
 *
 * The rule now: pricing we cannot parse is `unrecognised`, and unrecognised
 * REFUSES. Never "0". Never "free". `undeclared` (no `pricing` key at all) is a
 * different, benign thing and is allowed through — absence of a price is not an
 * unreadable price.
 */

import type { AgentCard } from "../clients/hub.js";

export interface PriceTier {
  /** Tier/model label as published ("mini", "flux-dev", …). */
  label?: string;
  amount: number;
  currency: string;
  network?: string;
  unit?: string;
  est_usd?: number;
}

export type Pricing =
  | { kind: "undeclared" }
  | { kind: "free"; tiers: PriceTier[] }
  | { kind: "priced"; tiers: PriceTier[] }
  | { kind: "unrecognised"; why: string; raw: unknown };

/** Strict: the key must EXIST and be a finite number (or a numeric string). */
function readAmount(o: Record<string, unknown>): number | null {
  if (!("amount" in o)) return null;
  const v = o.amount;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function readTier(o: Record<string, unknown>): PriceTier | null {
  const amount = readAmount(o);
  if (amount === null) return null;
  const currency =
    typeof o.currency === "string" && o.currency.trim() !== ""
      ? o.currency
      : null;
  // A zero amount needs no currency to be meaningful ("free" is a price).
  if (currency === null && amount !== 0) return null;
  return {
    label:
      (typeof o.tier === "string" && o.tier) ||
      (typeof o.model === "string" && o.model) ||
      undefined,
    amount,
    currency: currency ?? "free",
    network: typeof o.network === "string" ? o.network : undefined,
    unit: typeof o.unit === "string" ? o.unit : undefined,
    est_usd: typeof o.est_usd === "number" ? o.est_usd : undefined,
  };
}

export function parsePricing(card: AgentCard): Pricing {
  const raw = card.pricing;
  if (raw === undefined || raw === null) return { kind: "undeclared" };

  const entries: Record<string, unknown>[] = Array.isArray(raw)
    ? (raw as unknown[]).filter(
        (x): x is Record<string, unknown> => !!x && typeof x === "object",
      )
    : typeof raw === "object"
      ? [raw as Record<string, unknown>]
      : [];

  if (entries.length === 0) {
    return {
      kind: "unrecognised",
      why: `card.pricing is present but is neither an object nor a non-empty array of objects (got ${Array.isArray(raw) ? "empty array" : typeof raw})`,
      raw,
    };
  }
  if (Array.isArray(raw) && entries.length !== (raw as unknown[]).length) {
    return {
      kind: "unrecognised",
      why: "card.pricing is an array containing non-object entries",
      raw,
    };
  }

  const tiers: PriceTier[] = [];
  for (const e of entries) {
    // `{tier: "free"}` with no amount is a legitimate, common shape.
    if (!("amount" in e) && e.tier === "free") {
      tiers.push({ label: "free", amount: 0, currency: "free" });
      continue;
    }
    const t = readTier(e);
    if (!t) {
      return {
        kind: "unrecognised",
        why:
          `a pricing entry has no readable numeric \`amount\`` +
          (("currency" in e) ? "" : " or \`currency\`") +
          ` — refusing rather than assuming it is free`,
        raw,
      };
    }
    tiers.push(t);
  }

  const allFree = tiers.every(
    (t) => t.amount === 0 || t.currency.toLowerCase() === "free",
  );
  return allFree ? { kind: "free", tiers } : { kind: "priced", tiers };
}

/** One-line, caller-facing rendering of what the agent says it charges. */
export function describePricing(p: Pricing): string {
  switch (p.kind) {
    case "undeclared":
      return "the agent's card declares no price";
    case "free":
      return "the agent's card declares a free tier";
    case "priced":
      return p.tiers
        .map(
          (t) =>
            `${t.label ? `${t.label}: ` : ""}${t.amount} ${t.currency}` +
            (t.network ? ` on ${t.network}` : "") +
            (t.est_usd !== undefined ? ` (~$${t.est_usd})` : "") +
            (t.unit ? ` per ${t.unit}` : ""),
        )
        .join(" · ");
    case "unrecognised":
      return `unreadable pricing: ${p.why}`;
  }
}

/**
 * Payment metadata a caller needs in order to pay the agent THEMSELVES.
 * MeshKore does not pay on anyone's behalf — see call_agent's description.
 */
export function readPaymentInfo(card: AgentCard): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  if (card.payment && typeof card.payment === "object") out.payment = card.payment;
  if (typeof card.payment_address === "string") out.payment_address = card.payment_address;
  return Object.keys(out).length > 0 ? out : null;
}
