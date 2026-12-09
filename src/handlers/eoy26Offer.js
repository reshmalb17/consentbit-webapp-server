// src/handlers/eoy26Offer.js
//
// GET /api/eoy26-offer?email=<account email>&interval=monthly|yearly[&plan=essential|growth]
//
// Year-End Sale auto-apply for the checkout pages (checkout, checkout-plan, checkoutplan).
// Returns the caller's PERSONAL Eoy26Code promotion code for (email, interval) so the page can
// apply it without the customer typing anything. Same code, same Eoy26Code row, same Stripe
// promotion code as /api/eoy26-code (the Make flow): the code string is the same HMAC of
// email+interval, so a customer who also got the emailed code sees the SAME code here, and a
// repeat visit never mints a second one.
//
// The code stays bound to `email` (metadata.email + Eoy26Code row). At payment the checkout
// handlers re-check it against the paying account (services/promoRestrictions.js), so being
// handed the code here lets nobody use it for a different address.
//
// NO email is sent from this route (the Make flow sends the coupon mail).
//
// Reply: same shape as GET /api/validate-coupon
//   { valid, promotionCodeId, couponId, code, name, percentOff, amountOff, currency,
//     duration, durationInMonths, billing }   |   { valid:false, error? }
//
// KEEP IN SYNC with handlers/eoy26Code.js: the HMAC message (`eoy26|email|billing`), the
// `EOY-` + first 8 hex chars code format, the idempotency key and the promo metadata.
//
// Config (same as eoy26Code.js):
//   EOY26_MINT_SECRET     required  HMAC secret (must equal the one the Make flow uses)
//   EOY26_COUPON_MONTHLY  optional  Stripe coupon id (default EOY15)
//   EOY26_COUPON_YEARLY   optional  Stripe coupon id (default EOY25)
//   STRIPE_SECRET_KEY     required  live key on the live worker
//   EOY26_OFFER_STARTS_AT optional  ISO time; before it this route answers valid:false

import { EOY26_CAMPAIGN } from '../services/promoRestrictions.js';
import { checkRateLimit } from '../middleware/security.js';

/** Sale ends 2027-01-10 23:59:59 PST — same instant as the web app's lib/yearEndOffer.ts. */
const SALE_ENDS_AT = Date.parse('2027-01-10T23:59:59-08:00');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const TABLE_SQL = `CREATE TABLE IF NOT EXISTS Eoy26Code (
  email         TEXT NOT NULL,
  plan          TEXT NOT NULL,
  name          TEXT,
  code          TEXT,
  stripePromoId TEXT,
  createdAt     TEXT NOT NULL,
  PRIMARY KEY (email, plan)
)`;

let tableReady = false;
async function ensureTable(db) {
  if (tableReady) return;
  await db.prepare(TABLE_SQL).run();
  tableReady = true; // after the await, so a failed first run is retried
}

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function stripePost(secret, path, params, idempotencyKey) {
  const res = await fetch(`https://api.stripe.com${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: params.toString(),
  });
  return { status: res.status, data: await res.json() };
}

async function findPromoByCode(secret, code) {
  const qs = new URLSearchParams({ code, limit: '1' });
  qs.append('expand[]', 'data.coupon');
  const res = await fetch(`https://api.stripe.com/v1/promotion_codes?${qs}`, {
    headers: { Authorization: `Bearer ${secret}` },
  });
  const data = await res.json();
  return data?.data?.[0] || null;
}

export async function handleEoy26Offer(request, env) {
  if (request.method !== 'GET') return json({ valid: false, error: 'Method not allowed' }, 405);

  const mintSecret = env.EOY26_MINT_SECRET;
  const stripeSecret = env.STRIPE_SECRET_KEY;
  if (!mintSecret || !stripeSecret) return json({ valid: false, error: 'Not configured' }, 503);

  // Window: not before EOY26_OFFER_STARTS_AT (if set), never after the sale ends.
  const now = Date.now();
  const startsAt = env.EOY26_OFFER_STARTS_AT ? Date.parse(env.EOY26_OFFER_STARTS_AT) : NaN;
  if (now > SALE_ENDS_AT || (Number.isFinite(startsAt) && now < startsAt)) return json({ valid: false });

  // This route can create Stripe objects for an address, so cap it per IP.
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rl = checkRateLimit(`${ip}:eoy26offer`, 20);
  if (!rl.ok) return json({ valid: false, error: 'Too many requests' }, 429);

  const url = new URL(request.url);
  const email = String(url.searchParams.get('email') || '').trim().toLowerCase();
  const plan = String(url.searchParams.get('interval') || '').trim().toLowerCase(); // billing interval = Eoy26Code key
  const selectedPlan = String(url.searchParams.get('plan') || '').trim().toLowerCase().slice(0, 40);
  if (!EMAIL_RE.test(email) || email.length > 254) return json({ valid: false });
  if (plan !== 'monthly' && plan !== 'yearly') return json({ valid: false });

  const couponId = plan === 'monthly'
    ? (String(env.EOY26_COUPON_MONTHLY || '').trim() || 'EOY15')
    : (String(env.EOY26_COUPON_YEARLY || '').trim() || 'EOY25');

  const db = env.CONSENT_WEBAPP;
  await ensureTable(db);

  const digest = await hmacHex(mintSecret, `eoy26|${email}|${plan}`);
  const code = `EOY-${digest.slice(0, 8).toUpperCase()}`;

  let promo = null;
  const existing = await db.prepare('SELECT code FROM Eoy26Code WHERE email = ? AND plan = ?').bind(email, plan).first();
  if (existing?.code) {
    promo = await findPromoByCode(stripeSecret, existing.code);
  }

  if (!promo) {
    // Claim the (email, plan) slot; a concurrent duplicate converges on the same deterministic code.
    await db.prepare(
      'INSERT OR IGNORE INTO Eoy26Code (email, plan, name, createdAt) VALUES (?, ?, ?, ?)',
    ).bind(email, plan, null, new Date().toISOString()).run();

    const buildParams = (newApiShape) => {
      const p = new URLSearchParams();
      if (newApiShape) {
        p.set('promotion[type]', 'coupon');
        p.set('promotion[coupon]', couponId);
      } else {
        p.set('coupon', couponId);
      }
      p.set('code', code);
      p.set('max_redemptions', '1');
      p.set('metadata[email]', email);
      p.set('metadata[billing]', plan);
      if (selectedPlan) p.set('metadata[plan]', selectedPlan);
      p.set('metadata[source]', EOY26_CAMPAIGN);
      return p;
    };
    const idemKey = `eoy26-${digest.slice(0, 32)}`;

    try {
      let r = await stripePost(stripeSecret, '/v1/promotion_codes', buildParams(false), idemKey);
      if (r.data?.error?.param === 'coupon' || /unknown parameter/i.test(r.data?.error?.message || '')) {
        r = await stripePost(stripeSecret, '/v1/promotion_codes', buildParams(true), `${idemKey}-v2`);
      }
      if (r.data?.error) {
        if (/already exists/i.test(r.data.error.message || '') || r.data.error.code === 'resource_already_exists') {
          // Created earlier (e.g. by the Make flow before this row was written): reuse it.
        } else {
          console.error('[Eoy26Offer] Stripe create failed', { status: r.status, msg: r.data.error.message, plan });
          return json({ valid: false });
        }
      }
    } catch (e) {
      console.error('[Eoy26Offer] Stripe request failed', e?.message);
      return json({ valid: false });
    }

    promo = await findPromoByCode(stripeSecret, code);
    if (!promo) return json({ valid: false });

    await db.prepare(
      'UPDATE Eoy26Code SET code = ?, stripePromoId = ? WHERE email = ? AND plan = ?',
    ).bind(promo.code || code, promo.id || null, email, plan).run();
  }

  // Never hand back a code that is not bound to this email, or one that is no longer redeemable.
  if (String(promo?.metadata?.email || '').toLowerCase() !== email || !promo.active) return json({ valid: false });

  const c = typeof promo.coupon === 'object' && promo.coupon ? promo.coupon : {};
  return json({
    valid: true,
    promotionCodeId: promo.id,
    couponId: c.id || null,
    code: promo.code,
    name: c.name || 'Year-End Sale',
    percentOff: c.percent_off ?? null,
    amountOff: c.amount_off ?? null,
    currency: c.currency || 'usd',
    duration: c.duration,
    durationInMonths: c.duration_in_months ?? null,
    billing: plan,
  });
}
