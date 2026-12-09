// Per-customer promo code restrictions.
//
// WHY THIS EXISTS
// Stripe can restrict a promotion code to one Customer (`promotion_code.customer`),
// but that only bites when the Checkout Session / Subscription already has a
// `customer` attached. Our main checkout path (createCheckoutSession.js) sends
// `customer_email` only — Stripe creates the Customer *after* checkout completes —
// so there is no Customer object to compare against and the restriction is never
// enforced. Result: a "limit to one customer" code works for everybody.
//
// This module enforces the restriction ourselves, keyed on the account email we
// already have server-side, before the discount is ever attached to Stripe.
//
// To restrict a new code: add one entry below (code lowercased, emails lowercased).
// Codes NOT listed here are unrestricted and behave exactly as before.

const RESTRICTED_CODES = {
  consent35: ['rodrigo.rejman@platanhotels.pl'],
  demo100: ['reshma@seattlenewmedia.com'],
  mtcweb44: ['michele@mtcweb.co'],
};

const norm = (v) => (v == null ? '' : String(v).trim().toLowerCase());

/** True if this customer-facing code string has an email allowlist. */
export function isRestrictedCode(code) {
  return Object.prototype.hasOwnProperty.call(RESTRICTED_CODES, norm(code));
}

/**
 * Check a customer-facing code string ("CONSENT35") against an account email.
 * Unrestricted codes always pass.
 */
export function isCodeAllowedForEmail(code, email) {
  const allowed = RESTRICTED_CODES[norm(code)];
  if (!allowed) return true;
  return allowed.includes(norm(email));
}

/**
 * Campaign marker stamped on codes minted by handlers/eoy26Code.js
 * (metadata.campaign). Codes carrying it are single-person codes: they are bound to
 * metadata.email and their shared coupon must never be used on the raw-coupon path.
 */
export const EOY26_CAMPAIGN = 'eoy26';

/**
 * Check a Stripe promotion-code OBJECT against the account email.
 *
 * - metadata.email set (codes minted by /api/eoy26-code, or any code created with that
 *   metadata): only that email may redeem. A missing caller email is denied.
 * - metadata.plan_type set and `interval` given: the code only works on that interval.
 * - otherwise: falls through to the RESTRICTED_CODES allowlist above, so every existing
 *   code behaves exactly as before.
 */
export function isPromoAllowedForEmail(promo, email, interval) {
  const boundEmail = norm(promo?.metadata?.email);
  if (boundEmail) {
    if (norm(email) !== boundEmail) return false;
    // `billing` is the key the Make scenario uses; `plan_type` is accepted too (eoy26Code.js).
    const planType = norm(promo?.metadata?.billing || promo?.metadata?.plan_type);
    if (planType && interval && norm(interval) !== planType) return false;
    return true;
  }
  // Fail closed: a personal end-of-year code (EOY-XXXXXXXX, minted by /api/eoy26-code) is only
  // valid with an email bound in metadata. One created by hand without it must not work for everyone.
  if (/^EOY-[0-9A-F]{8}$/i.test(String(promo?.code || '').trim())) return false;
  return isCodeAllowedForEmail(promo?.code, email);
}

/**
 * Authoritative end-of-year check against the Eoy26Code table (email + billing the code was
 * issued for). Independent of Stripe metadata, so a code created without metadata is still
 * bound. Returns a rejection message, or null when the code is not an issued personal code
 * (other checks still apply) or the caller is the rightful owner on the right interval.
 */
export async function eoyCodeDeniedReason(db, code, email, interval) {
  if (!db || !code) return null;
  try {
    const row = await db
      .prepare('SELECT email, plan FROM Eoy26Code WHERE code = ? COLLATE NOCASE LIMIT 1')
      .bind(String(code).trim())
      .first();
    if (!row) return null;
    if (norm(email) !== norm(row.email)) return PROMO_NOT_ALLOWED_MESSAGE;
    const plan = norm(row.plan);
    if (interval && plan && norm(interval) !== plan) {
      const word = plan === 'yearly' ? 'Yearly' : plan === 'monthly' ? 'Monthly' : plan;
      return `This code is for ${plan} plans only.`;
    }
    return null;
  } catch (e) {
    console.warn('[PromoRestrictions] Eoy26Code lookup failed', e?.message);
    return null;
  }
}

/** True when a code must be judged against a caller email (bound in metadata, or an EOY-… personal code). */
export function isPersonalEoyCode(promo) {
  return /^EOY-[0-9A-F]{8}$/i.test(String(promo?.code || '').trim());
}

/**
 * Message for a rejected promo. A personal code that is only for one billing interval
 * (metadata.billing / plan_type) used on the other one gets a specific, actionable message
 * instead of the generic "not available for your account".
 */
export function promoNotAllowedMessage(promo, email, interval) {
  const boundEmail = norm(promo?.metadata?.email);
  const planType = norm(promo?.metadata?.billing || promo?.metadata?.plan_type);
  if (boundEmail && boundEmail === norm(email) && planType && interval && norm(interval) !== planType) {
    const word = planType === 'yearly' ? 'yearly' : planType === 'monthly' ? 'monthly' : planType;
    return `This code is for ${word} plans only.`;
  }
  return PROMO_NOT_ALLOWED_MESSAGE;
}

/** True when a code object is bound to one email via metadata (needs a caller email to judge). */
export function isEmailBoundPromo(promo) {
  return !!norm(promo?.metadata?.email);
}

/** Message shown when a restricted code is used by the wrong account. */
export const PROMO_NOT_ALLOWED_MESSAGE = 'This promo code is not available for your account';

/**
 * Guard for handlers that only have a promo_xxx id. Resolves the id to its
 * customer-facing code via Stripe, then applies the allowlist.
 *
 * Returns { allowed: true, code } or { allowed: false, reason }.
 * A lookup failure denies (fail-closed) — the caller already treats an
 * unverifiable promotion code as a hard error.
 */
export async function isPromotionCodeAllowedForEmail(secret, promotionCodeId, email, interval, db) {
  if (!promotionCodeId) return { allowed: true, code: null };
  try {
    const res = await fetch(
      `https://api.stripe.com/v1/promotion_codes/${encodeURIComponent(promotionCodeId)}`,
      { headers: { Authorization: `Bearer ${secret}` } },
    );
    const promo = await res.json();
    if (promo.error) {
      console.warn('[PromoRestrictions] lookup error', promo.error?.message);
      return { allowed: false, reason: 'Promotion code could not be verified', code: null };
    }
    const code = promo.code || null;
    const eoyBlock = await eoyCodeDeniedReason(db, code, email, interval);
    if (eoyBlock || !isPromoAllowedForEmail(promo, email, interval)) {
      console.warn('[PromoRestrictions] denied', { code, email, promotionCodeId, interval });
      return { allowed: false, reason: eoyBlock || promoNotAllowedMessage(promo, email, interval), code };
    }
    return { allowed: true, code };
  } catch (e) {
    console.error('[PromoRestrictions] lookup failed', e?.message);
    return { allowed: false, reason: 'Promotion code could not be verified', code: null };
  }
}

/**
 * Guard for the raw-coupon path (`discounts[0][coupon]` = coup_xxx), which would
 * otherwise sidestep every promotion-code check. Denies if the coupon backs a
 * restricted code the caller is not on the allowlist for.
 *
 * Returns { allowed: true } or { allowed: false, reason }.
 */
export async function isCouponIdAllowedForEmail(secret, couponId, email) {
  if (!couponId) return { allowed: true };
  try {
    const params = new URLSearchParams({ coupon: couponId, limit: '100' });
    const res = await fetch(
      `https://api.stripe.com/v1/promotion_codes?${params.toString()}`,
      { headers: { Authorization: `Bearer ${secret}` } },
    );
    const data = await res.json();
    if (data.error) {
      console.warn('[PromoRestrictions] coupon lookup error', data.error?.message);
      return { allowed: false, reason: 'Coupon could not be verified' };
    }
    // Campaign coupons are shared by every per-person code, so using the bare coupon id
    // would skip both the email binding and max_redemptions. Refuse it on this path.
    if (Array.isArray(data.data) && data.data.some((pc) => pc?.metadata?.source === EOY26_CAMPAIGN || pc?.metadata?.campaign === EOY26_CAMPAIGN)) {
      console.warn('[PromoRestrictions] denied raw campaign coupon', { couponId, email });
      return { allowed: false, reason: PROMO_NOT_ALLOWED_MESSAGE };
    }
    const codes = Array.isArray(data.data) ? data.data.map((pc) => pc.code) : [];
    const blocking = codes.find((c) => isRestrictedCode(c) && !isCodeAllowedForEmail(c, email));
    if (blocking) {
      console.warn('[PromoRestrictions] denied raw coupon', { couponId, blocking, email });
      return { allowed: false, reason: PROMO_NOT_ALLOWED_MESSAGE };
    }
    return { allowed: true };
  } catch (e) {
    console.error('[PromoRestrictions] coupon lookup failed', e?.message);
    return { allowed: false, reason: 'Coupon could not be verified' };
  }
}
