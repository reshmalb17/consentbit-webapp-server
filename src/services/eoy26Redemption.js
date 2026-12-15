// Records that a personal Year-End Sale code (Eoy26Code table) was actually used.
//
// Called from the Stripe webhook on customer.subscription.created / .updated. Writes
// Eoy26Code.redeemedAt + redeemedSubscriptionId once, and never clears them.
// Columns are added by hand: scripts/eoy26-redemption-columns.sql. Until then this only warns.
//
// The EOY coupons only discount the first period, so Stripe can drop the discount from the
// subscription early. The first invoice keeps it, which is why both are read.
//
// scripts/eoy26-redemption-backfill.mjs has its own copy of promoUses(); keep them in step.

/** Statuses that count as a real redemption; 'incomplete' is a declined or abandoned card. */
const COUNTED = new Set(['trialing', 'active']);

/** Promotion code ids on the expanded discounts of a subscription or invoice, with the date applied. */
function promoUses(object) {
  if (!object || typeof object !== 'object') return [];
  const list = [object.discount, ...(Array.isArray(object.discounts) ? object.discounts : [])];
  const uses = [];
  for (const d of list) {
    if (!d || typeof d !== 'object') continue; // an unexpanded di_… id carries no promotion code
    const promo = d.promotion_code;
    const promoId = typeof promo === 'string' ? promo : promo?.id;
    if (promoId) uses.push({ promoId, start: d.start || null });
  }
  return uses;
}

/** True when this event can be the first sight of a redemption. */
function worthChecking(type, event, sub) {
  if (!COUNTED.has(sub?.status)) return false;
  if (type === 'customer.subscription.created') return true;
  const changed = event?.data?.previous_attributes || {};
  return ['status', 'discount', 'discounts', 'latest_invoice', 'items'].some((k) => k in changed);
}

export async function recordEoy26Redemption(env, db, event) {
  try {
    const type = event?.type;
    const sub = event?.data?.object;
    if (!sub?.id || !env.STRIPE_SECRET_KEY || !worthChecking(type, event, sub)) return;

    // No open codes (or table / columns missing, which throws): no Stripe call.
    const open = await db
      .prepare('SELECT 1 AS n FROM Eoy26Code WHERE redeemedAt IS NULL AND stripePromoId IS NOT NULL LIMIT 1')
      .first();
    if (!open) return;

    const res = await fetch(
      `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(sub.id)}?expand[]=discounts&expand[]=latest_invoice.discounts`,
      { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } },
    );
    const full = await res.json();
    if (full?.error) {
      console.warn('[Eoy26Redemption] subscription fetch failed', sub.id, full.error.message);
      return;
    }

    for (const use of [...promoUses(full), ...promoUses(full.latest_invoice)]) {
      const at = use.start ? new Date(use.start * 1000).toISOString() : new Date().toISOString();
      await db
        .prepare('UPDATE Eoy26Code SET redeemedAt = ?, redeemedSubscriptionId = ? WHERE stripePromoId = ? AND redeemedAt IS NULL')
        .bind(at, sub.id, use.promoId)
        .run();
    }
  } catch (e) {
    console.warn('[Eoy26Redemption] not recorded', e?.message);
  }
}
