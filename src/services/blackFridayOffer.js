// Black Friday offer — default promotion code for plan changes made without an explicit code.
// Used by the Webflow / Framer upgrade handlers and changeTier when the request has no
// promotionCodeId, so the app's upgrade preview and charge reflect the discount with no app change.
//
// Basic + Essential → BF20OFF (20%), Growth → BF30OFF (30%), both 3 months (Stripe).
// Each plan has its own end time, matching the expiry of its Stripe promotion code.
// Past that time nothing is applied for that plan. To end an offer early, move its time back.
//   BF20OFF (Basic/Essential) expires 2026-12-01 07:59 UTC (Nov 30 11:59 PM PST).
//   BF30OFF (Growth)          expires 2026-12-01 07:59 UTC (Nov 30 11:59 PM PST).

const OFFER_BY_PLAN = {
  basic: { promotionCodeId: 'promo_1Uha48JwcuG9163M11ETwTPe', activeUntilMs: Date.parse('2026-12-01T07:59:00Z') }, // BF20OFF
  essential: { promotionCodeId: 'promo_1Uha48JwcuG9163M11ETwTPe', activeUntilMs: Date.parse('2026-12-01T07:59:00Z') }, // BF20OFF
  growth: { promotionCodeId: 'promo_1Uha0iJwcuG9163MQPthoTxz', activeUntilMs: Date.parse('2026-12-01T07:59:00Z') }, // BF30OFF
};

// ── Year-End Sale 2026 ────────────────────────────────────────────────────────
// 15% off monthly plans, 25% off yearly plans. Live 2026-12-10 00:00 PST to 2027-01-10 23:59:59 PST.
// Stripe promotion codes have no start date, so the start is enforced HERE; the end must match the
// promotion code's own expires_at (2027-01-11T07:59:59Z). Keep in sync with consentbitwebapp
// lib/yearEndOffer.ts.
// FILL IN the two promo_ ids from LIVE Stripe (YE15OFF / YE25OFF). While they are empty nothing is
// applied, so deploying this file before the codes exist is harmless.
const YEAR_END_STARTS_AT_MS = Date.parse('2026-12-10T00:00:00-08:00');
const YEAR_END_ENDS_AT_MS = Date.parse('2027-01-10T23:59:59-08:00');
const YEAR_END_PROMO_BY_INTERVAL = {
  monthly: '', // YE15OFF — 15% off, monthly prices only
  yearly: '', // YE25OFF — 25% off, yearly prices only
};

function yearEndPromotionCode(planId, interval, now, env) {
  if (!['basic', 'essential', 'growth'].includes(planId)) return null;
  if (now < YEAR_END_STARTS_AT_MS || now >= YEAR_END_ENDS_AT_MS) return null;
  // Live promo ids do not exist in test mode (see the 2026-11-27 note below).
  if (/^(sk|rk)_test_/.test(String(env?.STRIPE_SECRET_KEY || ''))) return null;
  return YEAR_END_PROMO_BY_INTERVAL[interval === 'yearly' ? 'yearly' : 'monthly'] || null;
}

/**
 * Promotion code ID to apply for this plan, or null when the offer is off or the plan has none.
 * The ids above exist in LIVE Stripe only. Pass `env`: on a worker with a test-mode key (the test
 * worker) nothing is applied, otherwise Stripe answers "No such promotion_code" and every tier
 * change fails with "Promotion code could not be verified" (2026-11-27).
 */
export function defaultPromotionCodeForPlan(planId, now = Date.now(), env = null, interval = 'monthly') {
  const yearEnd = yearEndPromotionCode(planId, interval, now, env);
  if (yearEnd) return yearEnd;
  // Black Friday ended 2026-12-01 — automatic coupon is commented out, so no default code is
  // applied anywhere (changeTier, createCheckoutSession, webflowUpgrade, framerUpgrade).
  // For the next offer: put the new promo ids + end times in OFFER_BY_PLAN and restore the lines below.
  return null;
  // if (/^(sk|rk)_test_/.test(String(env?.STRIPE_SECRET_KEY || ''))) return null;
  // const offer = OFFER_BY_PLAN[planId];
  // if (!offer || now >= offer.activeUntilMs) return null;
  // return offer.promotionCodeId;
}
