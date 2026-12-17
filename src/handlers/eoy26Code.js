// src/handlers/eoy26Code.js
//
// POST /api/eoy26-code     (server-to-server: called by the Make.com scenario)
// Header: X-Eoy26-Key: <env.EOY26_MINT_SECRET>
// Body:   { name?, email, billing: 'monthly' | 'yearly', plan?: 'essential' | 'growth' | ..., customer_id? }
//         (legacy: `plan: 'monthly' | 'yearly'` with no `billing` is still accepted)
// Reply:  { success: true }  — the code is NOT in the reply; it is emailed (Brevo) to `email`.
//         A repeat request for the same email + billing re-sends the SAME code.
//
// End-of-year sale: every signup gets ONE personal Stripe promotion code per plan.
//   - The code is bound to the signup email (metadata.email). The checkout / upgrade /
//     validate handlers reject it for any other account (services/promoRestrictions.js,
//     isPromoAllowedForEmail), and the shared coupon cannot be used bare (raw-coupon guard).
//   - No expires_at: a code stays usable, but only by that one person (max_redemptions 1).
//   - Submitting the form again returns the SAME code — Eoy26Code has one row per
//     (email, plan), so nothing new is minted.
//
// The code string is derived from an HMAC of email+plan, so a retry after a half-finished
// request (Stripe created, DB write lost) lands on the same code instead of a second one,
// and codes cannot be guessed without the secret.
//
// Config (wrangler secret / vars):
//   EOY26_MINT_SECRET          required  shared secret Make sends in X-Eoy26-Key
//   EOY26_COUPON_MONTHLY       optional  Stripe coupon id for monthly (default EOY15)
//   EOY26_COUPON_YEARLY        optional  Stripe coupon id for yearly (default EOY25)
//   EOY26_FROM_EMAIL           optional  sender for the code email (default web@marketing.consentbit.com)
//                                        (must be a verified Brevo sender); EOY26_FROM_NAME optional
//   EOY26_EMAIL_ASSET_BASE     optional  where the email images live (default https://accounts.consentbit.com/email)
//   STRIPE_SECRET_KEY          required  live key on the live worker (coupons are per mode)

import { EOY26_CAMPAIGN } from '../services/promoRestrictions.js';
import { sendBrevoEmail } from '../services/email.js';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Images are served from the webapp's public/email/ folder (data: URIs are stripped by Gmail and
// the hero alone would push the message past Gmail's 102 KB clip). Override with EOY26_EMAIL_ASSET_BASE.
const FONT_STACK = "'DM Sans', Arial, Helvetica, sans-serif";
const HEAD_STACK = "'Funnel Display', 'Segoe UI', Arial, Helvetica, sans-serif";

function buildCodeEmailHtml(env, { firstName, email, code, billing }) {
  const isYearly = String(billing || '').toLowerCase() === 'yearly';
  const base = String(env.EOY26_EMAIL_ASSET_BASE || 'https://accounts.consentbit.com/email').replace(/\/+$/, '');
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>Your ConsentBit holiday gift</title>
<link href="https://fonts.googleapis.com/css2?family=Funnel+Display:wght@500;600;700&family=DM+Sans:wght@400;500;700&display=swap" rel="stylesheet">
<style>
  body{margin:0;padding:0;width:100%!important;-webkit-text-size-adjust:100%}
  table{border-collapse:collapse}
  img{border:0;outline:none;text-decoration:none;display:block}
  a{text-decoration:none}
  @media screen and (max-width:620px){.container{width:100%!important}.px{padding-left:24px!important;padding-right:24px!important}.ticket-cell{display:block!important;width:100%!important;border-left:0!important;border-top:1px solid #2A3566!important;padding:20px 24px!important;box-sizing:border-box!important}.ticket-cell.first{border-top:0!important}.h1{font-size:34px!important;line-height:40px!important}}
</style></head>
<body style="margin:0;padding:0;background-color:#EEF2F8;">
<div style="display:none;max-height:0;overflow:hidden;font-size:1px;line-height:1px;color:#EEF2F8;opacity:0;">Your personal ConsentBit coupon code is inside.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#EEF2F8" style="background-color:#EEF2F8;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" class="container" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;">

  <tr><td bgcolor="#0A0F2C" style="background-color:#0A0F2C;border-radius:20px 20px 0 0;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td class="px" style="padding:28px 40px 8px;"><a href="https://www.consentbit.com/"><img src="${base}/consentbit-logo-light.png?v=2" width="176" height="22" alt="ConsentBit" style="width:176px;height:22px;"></a></td></tr>
      <tr><td class="px" align="center" style="padding:28px 40px 0;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #2F3B70;border-radius:999px;"><tr><td valign="middle" style="padding:8px 0 8px 16px;line-height:0;font-size:0;"><img src="${base}/snowflake.png" width="13" height="14" alt="" style="display:block;width:13px;height:14px;border:0;"></td><td valign="middle" style="padding:8px 16px 8px 9px;font-family:${FONT_STACK};font-size:12px;line-height:14px;font-weight:700;letter-spacing:2.5px;color:#FFFFFF;white-space:nowrap;">END OF YEAR SALE</td></tr></table>
      </td></tr>
      <tr><td class="px h1" align="center" style="padding:20px 48px 0;font-family:${HEAD_STACK};font-size:44px;line-height:50px;font-weight:600;letter-spacing:-1px;color:#FFFFFF;">Your ConsentBit <span style="color:#8EC3FF;">holiday gift.</span></td></tr>
      <tr><td style="padding:28px 0 0;"><img src="${base}/eoy-hero.jpg?v=2" width="600" alt="A glowing ConsentBit privacy shield inside a snow globe" style="width:100%;max-width:600px;height:auto;"></td></tr>
      <tr><td style="padding:0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#141B45" style="background-color:#141B45;border-top:1px solid #2A3566;"><tr>
          <td class="ticket-cell first" width="50%" valign="top" style="padding:24px 22px 24px 40px;">
            <div style="font-family:${FONT_STACK};font-size:11px;font-weight:700;letter-spacing:2px;color:#9AA6CF;">MONTHLY PLANS</div>
            <div style="padding-top:8px;font-family:${HEAD_STACK};font-size:30px;line-height:36px;font-weight:600;color:#FFFFFF;">15% off</div>
          </td>
          <td class="ticket-cell" width="50%" valign="top" style="padding:24px 22px 24px 40px;border-left:1px solid #2A3566;">
            <div style="font-family:${FONT_STACK};font-size:11px;font-weight:700;letter-spacing:2px;color:#9AA6CF;">YEARLY PLANS</div>
            <div style="padding-top:8px;font-family:${HEAD_STACK};font-size:30px;line-height:36px;font-weight:600;color:#FFFFFF;">25% off</div>
          </td>
        </tr></table>
      </td></tr>
    </table>
  </td></tr>

  <tr><td bgcolor="#FFFFFF" style="background-color:#FFFFFF;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td class="px" style="padding:44px 56px 0;font-family:${FONT_STACK};font-size:17px;line-height:28px;color:#2B2F45;">
        <p style="margin:0 0 18px;">Hi ${esc(firstName)},</p>
        <p style="margin:0 0 18px;">Wishing you a beautiful holiday season filled with joy, warmth, and wonderful moments!</p>
        <p style="margin:0 0 18px;">Thank you for taking the time to explore ConsentBit and share your details with us. As a little holiday treat, we'd love to offer you a discount on your ConsentBit subscription.</p>
        <p style="margin:0 0 12px;"><strong style="color:#0E0A25;">Your Holiday Gift:</strong></p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F0F5FF;border:1px dashed #9BB5ED;border-radius:8px;margin-bottom:12px;"><tr><td align="center" style="padding:22px;">
          <p style="margin:0 0 8px;font-size:12px;color:#555555;text-transform:uppercase;letter-spacing:1px;">&#127873; ${isYearly ? 'Yearly' : 'Monthly'} Coupon Code</p>
          <p style="margin:0;font-family:${HEAD_STACK};font-size:26px;font-weight:700;color:#02040C;letter-spacing:1px;">${esc(code)}</p>
        </td></tr></table>
        <p style="margin:0 0 18px;font-size:14px;line-height:22px;color:#555555;">Simply apply this code at checkout to enjoy your special offer. It works only on ${isYearly ? 'yearly' : 'monthly'} plans, with the email address you signed up with (${esc(email)}).</p>
        <p style="margin:0 0 18px;">We look forward to welcoming you to ConsentBit and helping you make website privacy simpler.</p>
        <p style="margin:0;">Here's to a wonderful holiday season and an even better year ahead!</p>
      </td></tr>
      <tr><td class="px" style="padding:24px 56px 0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="border-top:1px solid #E2E7F1;padding-top:20px;font-family:${FONT_STACK};font-size:17px;line-height:28px;color:#2B2F45;">
          Warm regards,<br><strong style="color:#0E0A25;">Team ConsentBit</strong><br>
          <span style="font-family:${HEAD_STACK};font-weight:600;color:#0777E6;">Consent, Done Better.</span>
        </td></tr></table>
      </td></tr>
      <tr><td style="padding:0 0 44px;font-size:0;line-height:0;">&nbsp;</td></tr>
    </table>
  </td></tr>

  <tr><td bgcolor="#0A0F2C" style="background-color:#0A0F2C;border-radius:0 0 20px 20px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td class="px" align="center" style="padding:30px 40px 8px;"><img src="${base}/consentbit-logo-light.png?v=2" width="128" height="16" alt="ConsentBit" style="width:128px;height:16px;"></td></tr>
      <tr><td class="px" align="center" style="padding:8px 40px 30px;font-family:${FONT_STACK};font-size:12px;line-height:19px;color:#8F9AC2;">Consent, Done Better.<br>You're receiving this email because you requested a ConsentBit coupon code.</td></tr>
    </table>
  </td></tr>

</table></td></tr></table></body></html>`;
}

// The code is delivered ONLY by email to the address it is bound to — the HTTP reply carries
// no code, so nobody calling this endpoint can read a code for someone else's address.
// "reshma kumar" -> "Reshma Kumar": capitalise the first letter of each word (after a space or hyphen);
// the rest is left as typed so names like "McDonald" are not damaged.
function capitalizeName(v) {
  return String(v || '').trim().replace(/(^|[\s-])(\p{L})/gu, (m, sep, ch) => sep + ch.toUpperCase());
}

async function sendCodeEmail(env, { email, name: rawName, code, billing, plan }) {
  const name = capitalizeName(rawName);
  const firstName = name.split(/\s+/)[0] || 'there';
  const subject = 'Your ConsentBit holiday gift 🎁';
  const html = buildCodeEmailHtml(env, { firstName, email, code, billing });
  const isYearlyCode = String(billing || "").toLowerCase() === "yearly";
  const text = `Hi ${firstName},

Wishing you a beautiful holiday season filled with joy, warmth, and wonderful moments!

Thank you for taking the time to explore ConsentBit and share your details with us. As a little holiday treat, we'd love to offer you a discount on your ConsentBit subscription.

Your Holiday Gift:
${isYearlyCode ? "Yearly" : "Monthly"} Coupon Code: ${code}
(Monthly plans: 15% off  |  Yearly plans: 25% off)

Simply apply this code at checkout to enjoy your special offer. It works only on ${isYearlyCode ? "yearly" : "monthly"} plans, with the email address you signed up with (${email}).

We look forward to welcoming you to ConsentBit and helping you make website privacy simpler.

Here's to a wonderful holiday season and an even better year ahead!

Warm regards,
Team ConsentBit
Consent, Done Better.`;
  // Sent from the marketing domain (default web@marketing.consentbit.com, override with
  // EOY26_FROM_EMAIL). That address must be a verified Brevo sender; if Brevo rejects it the
  // email is re-sent from the default sender so the customer still gets their code.
  // Replies still go to the monitored inbox (see sendBrevoEmail).
  const fromEmail = String(env.EOY26_FROM_EMAIL || "").trim() || "web@marketing.consentbit.com";
  const from = { email: fromEmail, name: String(env.EOY26_FROM_NAME || "").trim() || "ConsentBit" };
  let sent = false;
  try {
    sent = (await sendBrevoEmail(env, { to: email, name, subject, html, text, from })) !== false;
  } catch (e) {
    console.warn("[Eoy26] marketing sender threw", e?.message);
  }
  if (!sent) {
    console.warn("[Eoy26] marketing sender failed, retrying with default sender");
    sent = (await sendBrevoEmail(env, { to: email, name, subject, html, text })) !== false;
  }
  return sent;
}

/** Remember that the code email went out (shown as "Mail sent" in the admin EOY Leads tab). Best effort. */
async function markEmailSent(db, email, plan) {
  try {
    await db.prepare('UPDATE Eoy26Code SET emailSentAt = ? WHERE email = ? AND plan = ?').bind(new Date().toISOString(), email, plan).run();
  } catch (e) { console.warn('[Eoy26] emailSentAt not saved', e?.message); }
}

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
  // Additive: the plan picked on the form (essential / growth ...), shown in the admin EOY Leads tab.
  // Guarded so a failure here can never break code minting — saveSelectedPlan() below is guarded too.
  try { await db.prepare('ALTER TABLE Eoy26Code ADD COLUMN selectedPlan TEXT').run(); } catch (_) { /* already there */ }
  try { await db.prepare('ALTER TABLE Eoy26Code ADD COLUMN emailSentAt TEXT').run(); } catch (_) { /* already there */ }
  try { await db.prepare('ALTER TABLE Eoy26Code ADD COLUMN reminderSentAt TEXT').run(); } catch (_) { /* already there */ }
  // Where the lead came from (form UTM tags) — shown in the admin EOY Leads tab. Additive + guarded.
  for (const c of ['utmSource', 'utmMedium', 'utmContent']) {
    try { await db.prepare(`ALTER TABLE Eoy26Code ADD COLUMN ${c} TEXT`).run(); } catch (_) { /* already there */ }
  }
  // Flag is set only AFTER the await so a failed first run is retried (see OTP cold-start note).
  tableReady = true;
}

/** Remember which plan the lead picked on the form. Best effort; never blocks the code or the email. */
async function saveSelectedPlan(db, email, plan, selectedPlan) {
  if (!selectedPlan) return;
  try {
    await db.prepare('UPDATE Eoy26Code SET selectedPlan = ? WHERE email = ? AND plan = ?').bind(selectedPlan, email, plan).run();
  } catch (e) { console.warn('[Eoy26] selectedPlan not saved', e?.message); }
}

/** Remember the UTM tags from the form. A non-empty value overwrites; an empty one keeps what is stored, else "N/A" (so the admin tab can tell "no tag" from "not tracked yet"). Best effort. */
async function saveUtm(db, email, plan, utm) {
  try {
    await db.prepare(
      "UPDATE Eoy26Code SET utmSource = COALESCE(?, utmSource, 'N/A'), utmMedium = COALESCE(?, utmMedium, 'N/A'), utmContent = COALESCE(?, utmContent, 'N/A') WHERE email = ? AND plan = ?",
    ).bind(utm.source || null, utm.medium || null, utm.content || null, email, plan).run();
  } catch (e) { console.warn('[Eoy26] utm not saved', e?.message); }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

function timingSafeEqual(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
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
  const res = await fetch(`https://api.stripe.com/v1/promotion_codes?${qs}`, {
    headers: { Authorization: `Bearer ${secret}` },
  });
  const data = await res.json();
  return data?.data?.[0] || null;
}

export async function handleEoy26Code(request, env) {
  if (request.method !== 'POST') return json({ success: false, error: 'Method not allowed' }, 405);

  const mintSecret = env.EOY26_MINT_SECRET;
  const stripeSecret = env.STRIPE_SECRET_KEY;
  if (!mintSecret || !stripeSecret) {
    console.error('[Eoy26] EOY26_MINT_SECRET or STRIPE_SECRET_KEY not set');
    return json({ success: false, error: 'Not configured' }, 503);
  }
  if (!timingSafeEqual(request.headers.get('X-Eoy26-Key'), mintSecret)) {
    return json({ success: false, error: 'Unauthorized' }, 401);
  }

  let body;
  try { body = await request.json(); } catch { return json({ success: false, error: 'Invalid JSON' }, 400); }

  const email = String(body?.email || '').trim().toLowerCase();
  const name = String(body?.name || '').trim().slice(0, 120);
  // `billing` = monthly | yearly (the dedupe key). `plan` = the plan picked on the form
  // (essential / growth ...). Older callers sent monthly|yearly in `plan`; still accepted.
  const rawBilling = String(body?.billing || '').trim().toLowerCase();
  const rawPlan = String(body?.plan || '').trim().toLowerCase();
  const plan = rawBilling || rawPlan; // billing interval; used as the Eoy26Code key
  const selectedPlan = (rawBilling ? rawPlan : '').slice(0, 40);
  // UTM tags (Make sends utm_source / utm_medium / utm_content). Make leaves unmapped tags as "" — stored as none.
  const utmClean = (v) => String(v ?? '').trim().slice(0, 200);
  const utm = { source: utmClean(body?.utm_source), medium: utmClean(body?.utm_medium), content: utmClean(body?.utm_content) };
  const customerId = String(body?.customer_id || '').trim().slice(0, 64);
  if (!EMAIL_RE.test(email) || email.length > 254) return json({ success: false, error: 'Valid email required' }, 400);
  if (plan !== 'monthly' && plan !== 'yearly') return json({ success: false, error: "billing must be 'monthly' or 'yearly'" }, 400);

  const couponId = plan === 'monthly'
    ? (String(env.EOY26_COUPON_MONTHLY || '').trim() || 'EOY15')
    : (String(env.EOY26_COUPON_YEARLY || '').trim() || 'EOY25');

  const db = env.CONSENT_WEBAPP;
  await ensureTable(db);

  // Already issued? Return the same code — never mint a second one.
  const existing = await db.prepare('SELECT code FROM Eoy26Code WHERE email = ? AND plan = ?').bind(email, plan).first();
  if (existing?.code) {
    await saveSelectedPlan(db, email, plan, selectedPlan);
    await saveUtm(db, email, plan, utm);
    if (await sendCodeEmail(env, { email, name, code: existing.code, billing: plan, plan: selectedPlan })) await markEmailSent(db, email, plan);
    return json({ success: true });
  }

  // Claim the (email, plan) slot. A concurrent duplicate submission loses the INSERT but
  // converges on the same deterministic code below.
  await db.prepare(
    'INSERT OR IGNORE INTO Eoy26Code (email, plan, name, createdAt) VALUES (?, ?, ?, ?)',
  ).bind(email, plan, name || null, new Date().toISOString()).run();
  await saveSelectedPlan(db, email, plan, selectedPlan);
  await saveUtm(db, email, plan, utm);

  const digest = await hmacHex(mintSecret, `eoy26|${email}|${plan}`);
  const code = `EOY-${digest.slice(0, 8).toUpperCase()}`;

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
    if (customerId) p.set('metadata[customer_id]', customerId);
    if (name) p.set('metadata[name]', name);
    p.set('metadata[source]', EOY26_CAMPAIGN);
    return p;
  };
  // Stripe pins an idempotency key to the exact parameters of its first use (24h). The code string is one
  // of them, so it is part of the key: if the code format ever changes, the same person must not get a 400.
  const idemKey = `eoy26-${code}-${digest.slice(0, 24)}`;

  let promo = null;
  try {
    let r = await stripePost(stripeSecret, '/v1/promotion_codes', buildParams(false), idemKey);
    // Newer Stripe API versions replaced `coupon` with `promotion[coupon]`.
    if (r.data?.error?.param === 'coupon' || /unknown parameter/i.test(r.data?.error?.message || '')) {
      r = await stripePost(stripeSecret, '/v1/promotion_codes', buildParams(true), `${idemKey}-v2`);
    }
    if (r.data?.error) {
      // The code from an earlier half-finished attempt already exists — reuse it.
      if (/already exists/i.test(r.data.error.message || '') || r.data.error.code === 'resource_already_exists') {
        promo = await findPromoByCode(stripeSecret, code);
      }
      if (!promo) {
        console.error('[Eoy26] Stripe create failed', { status: r.status, msg: r.data.error.message, plan });
        return json({ success: false, error: 'Could not create code' }, r.status === 409 ? 409 : 502);
      }
    } else {
      promo = r.data;
    }
  } catch (e) {
    console.error('[Eoy26] Stripe request failed', e?.message);
    return json({ success: false, error: 'Could not create code' }, 502);
  }

  // Safety: never hand back a code that is not bound to this email.
  if (String(promo?.metadata?.email || '').toLowerCase() !== email) {
    console.error('[Eoy26] promo metadata mismatch', { code });
    return json({ success: false, error: 'Could not create code' }, 500);
  }

  await db.prepare(
    'UPDATE Eoy26Code SET code = ?, stripePromoId = ? WHERE email = ? AND plan = ?',
  ).bind(promo.code || code, promo.id || null, email, plan).run();

  if (await sendCodeEmail(env, { email, name, code: promo.code || code, billing: plan, plan: selectedPlan })) await markEmailSent(db, email, plan);
  return json({ success: true });
}
