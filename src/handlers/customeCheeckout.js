// POST /api/custom-checkout
//
// Implements the direct Stripe.js checkout flow:
//   Frontend tokenizes card with Stripe.js → sends paymentMethodId to this endpoint
//   Backend creates Stripe Customer + Subscription → charges card
//   On success: creates/finds user account, adds site, saves plan, returns session cookie
//
// Body (phase 1 — initial payment):
//   { paymentMethodId, email, domain, siteName, planId, interval }
//
// Body (phase 2 — after 3DS confirmation by frontend):
//   { subscriptionId, email, domain, siteName, planId, interval }
//
// Response on immediate success:
//   { success: true, provisioned: true, isNewUser, user, siteId, subscriptionId }
//   + Set-Cookie: sid=...
//
// Response when 3DS required:
//   { success: true, requiresAction: true, clientSecret, subscriptionId }
//   → frontend calls stripe.confirmCardPayment(clientSecret), then re-posts with subscriptionId

import {
  getUserByEmail,
  createUser,
  createSession,
  getOrCreateOrganizationForUser,
  createSite,
  saveSubscription,
  getSiteTrialUsed,
  isSiteTrialIneligible,
  markTrialUsed,
  generateUniqueLicenseKey,
  canonicalEmbedOrigin,
  buildEmbedScriptUrl,
  getSubscriptionByOrganization,
  getSubscriptionBySiteId,
  normalizeDomain,
  normalizeSignupSource,
  getSessionById,
  getUserById,
} from '../services/db.js';
import { periodStartOf, periodEndOf } from '../utils/stripePeriod.js';
import { setCustomerDefaultCard } from '../services/stripeCardPin.js';
import { flowLog } from '../utils/flowLog.js';
import {
  isRestrictedCode,
  isCodeAllowedForEmail,
  isPromoAllowedForEmail,
  eoyCodeDeniedReason,
  isEmailBoundPromo,
  PROMO_NOT_ALLOWED_MESSAGE,
  promoNotAllowedMessage,
} from '../services/promoRestrictions.js';
import { injectScriptIntoWebflowHead } from './webflowFreeRegister.js';
import { sendPaidPlanEmail } from '../services/email.js';
import { copyEmailToAdmins } from '../services/team.js';
import { addCustomerToClickUp, wasClickUpTaskCreated, markClickUpTaskCreated } from '../services/clickup.js';

const VALID_PLAN_IDS = ['basic', 'essential', 'growth'];

function isValidEmail(email) {
  const e = (email || '').trim().toLowerCase();
  return e.includes('@') && e.includes('.') && e.length <= 320;
}

function trimEnv(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s || null;
}

function toTimestamp(ts) {
  if (ts == null) return null;
  if (typeof ts === 'number') return new Date(ts * 1000).toISOString();
  return ts;
}

function getPriceId(env, planId, interval) {
  const key = `STRIPE_PRICE_${planId.toUpperCase()}_${interval === 'yearly' ? 'YEARLY' : 'MONTHLY'}`;
  return trimEnv(env[key]);
}

/**
 * Fire-and-forget PostHog capture. Reads POSTHOG_API_KEY (required) and
 * POSTHOG_HOST (optional, defaults to https://us.i.posthog.com).
 * Wrapped in ctx.waitUntil so the worker response isn't delayed.
 * No-op when the API key is not configured — never throws.
 */
function capturePosthog(env, ctx, { event, distinctId, properties }) {
  try {
    const apiKey = trimEnv(env.POSTHOG_API_KEY);
    if (!apiKey || !distinctId || !event) return;
    const host = trimEnv(env.POSTHOG_HOST) || 'https://us.i.posthog.com';
    const url = `${host.replace(/\/+$/, '')}/capture/`;
    const payload = {
      api_key: apiKey,
      event,
      distinct_id: distinctId,
      properties: properties || {},
      timestamp: new Date().toISOString(),
    };
    const p = fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch((err) => console.warn('[CustomCheckout] posthog capture failed', err?.message));
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(p);
    }
  } catch (e) {
    console.warn('[CustomCheckout] capturePosthog threw (non-fatal)', e?.message);
  }
}

async function fetchStripeInvoice(secret, subId, interval) {
  if (!secret || !subId) return null;
  try {
    const res = await fetch(
      `https://api.stripe.com/v1/invoices?subscription=${subId}&limit=1`,
      { headers: { Authorization: `Bearer ${secret}` } }
    );
    const json = await res.json();
    const inv = json?.data?.[0];
    if (!inv || inv.error) return null;
    return {
      invoiceNumber: inv.number || null,
      invoiceUrl:    inv.hosted_invoice_url || null,
      invoicePdf:    inv.invoice_pdf || null,
      amountPaid:    inv.amount_paid != null ? (inv.amount_paid / 100).toFixed(2) : null,
      currency:      (inv.currency || 'usd').toUpperCase(),
      date:          inv.created ? new Date(inv.created * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) : null,
      interval:      interval || 'monthly',
    };
  } catch (e) {
    console.warn('[CustomCheckout] could not fetch Stripe invoice', e?.message);
    return null;
  }
}

/** Find existing Stripe customer by email or create a new one, attaching the payment method. */
async function findOrCreateStripeCustomer(secret, email, paymentMethodId) {
  const normalized = email.trim().toLowerCase();
  const query = encodeURIComponent(`email:'${normalized}'`);
  const searchRes = await fetch(
    `https://api.stripe.com/v1/customers/search?query=${query}&limit=1`,
    { headers: { Authorization: `Bearer ${secret}` } },
  );
  const searchData = await searchRes.json();
  if (searchData.error) {
    throw new Error(searchData.error.message || 'Stripe customer search failed');
  }
  if (searchData.data?.length > 0 && searchData.data[0].id) {
    const customerId = searchData.data[0].id;
    await fetch(`https://api.stripe.com/v1/customers/${customerId}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ description: '' }).toString(),
    });
    if (paymentMethodId) {
      const attachRes = await fetch(`https://api.stripe.com/v1/payment_methods/${paymentMethodId}/attach`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ customer: customerId }).toString(),
      });
      const attachData = await attachRes.json();
      if (attachData.error) {
        if (attachData.error.code === 'payment_method_already_attached') {
          // Already attached to this customer — safe to proceed
        } else if (attachData.error.code === 'resource_missing') {
          throw new Error(
            `PaymentMethod ${paymentMethodId} not found in this Stripe account. ` +
            `This almost always means the frontend Stripe publishable key (pk_...) belongs to a different account or different mode (test vs live) than the backend's STRIPE_SECRET_KEY. ` +
            `Verify both keys come from the same Stripe account and are both either test or live.`
          );
        } else {
          throw new Error(attachData.error.message || 'Failed to attach payment method');
        }
      }
    }
    return customerId;
  }
  const params = new URLSearchParams();
  params.set('email', normalized);
  if (paymentMethodId) params.set('payment_method', paymentMethodId);
  const createRes = await fetch('https://api.stripe.com/v1/customers', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  });
  const created = await createRes.json();
  if (created.error) {
    throw new Error(created.error.message || 'Failed to create Stripe customer');
  }
  return created.id;
}

/**
 * Cancel the OLD Stripe subscription after an upgrade created a new one, so the
 * customer isn't billed for two plans. Immediate cancel (the user is now on the
 * new plan). Also removes the stale D1 row if it wasn't overwritten. Never throws.
 */
async function cancelOldStripeSubscription(secret, oldSubId, newSubId, db) {
  if (!secret || !oldSubId || oldSubId === newSubId) return;
  try {
    const res = await fetch(`https://api.stripe.com/v1/subscriptions/${oldSubId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${secret}` },
    });
    const data = await res.json().catch(() => null);
    if (data?.error && data.error.code !== 'resource_missing') {
      console.warn('[CustomCheckout] upgrade: Stripe cancel of old sub failed', data.error?.message);
    } else {
    }
    // Keep the old plan's D1 row (marked cancelled) instead of DELETING it, so its billing
    // history stays tracked to the site — otherwise the pre-upgrade plan's invoices vanish
    // from the UI, and the only way to show them would be to include untracked orphans.
    // resolveSubscription() already prefers the active/newest row, so a leftover cancelled
    // row never becomes the "current" plan.
    await db
      .prepare("UPDATE Subscription SET status = 'canceled', cancelAtPeriodEnd = 1, updatedAt = ?2 WHERE stripeSubscriptionId = ?1")
      .bind(oldSubId, new Date().toISOString())
      .run()
      .catch(() => {});
  } catch (e) {
    console.warn('[CustomCheckout] upgrade: could not cancel old subscription', e?.message);
  }
}

/**
 * After payment succeeds: find or create user account, create/get site, save subscription.
 * Order: payment already processed → create user → create org → create site → save sub → create session
 */
async function provisionAccount(db, env, request, ctx, {
  email,
  // True when this site already had a LIVE subscription being replaced — then its banner
  // region is kept instead of being reset to the gdpr default (see createSite).
  preserveBannerSettings = false,
  domain,
  siteName,
  planId,
  interval,
  stripeSubscriptionId,
  stripeCustomerId,
  stripePriceId,
  subscriptionStatus,
  currentPeriodStart,
  currentPeriodEnd,
  amountCents,
  billingEmail,
  wfSiteId,
  platform,
}) {
  const [existingUser] = await Promise.all([getUserByEmail(db, email)]);
  const isNewUser = !existingUser;
  // This endpoint serves BOTH the webapp checkout and plugin checkouts — see the
  // `platformSiteIdToStore` branch below, which stores a platformSiteId and assumes
  // 'webflow' whenever wfSiteId is present. So `platform` being absent does NOT mean
  // "webapp": a plugin checkout that simply didn't name its platform lands here too.
  // wfSiteId is the tell. Only a checkout with no plugin site id at all is provably a
  // webapp signup; a nameless plugin checkout leaves the origin unrecorded (null)
  // rather than being mislabelled 'webapp'.
  const checkoutSource = normalizeSignupSource(platform) || (wfSiteId ? null : 'webapp');
  const user = existingUser ?? await createUser(db, { email, name: null, signupSource: checkoutSource });
  // Origin to report to analytics: what the plugin declared, else the account's recorded
  // signup source. Never a bare 'webapp' default — an unknown stays unknown (null).
  const attributionPlatform =
    normalizeSignupSource(platform) || normalizeSignupSource(existingUser?.signupSource) || (isNewUser ? checkoutSource : null);

  const orgName = user.name ? `${user.name}'s Organization` : 'My Organization';
  const org = await getOrCreateOrganizationForUser(db, { userId: user.id, organizationName: orgName });
  const organizationId = org?.id ?? org?.organizationId;

  const embedOrigin = canonicalEmbedOrigin(request, env);
  const site = await createSite(db, {
    organizationId,
    name: siteName || domain,
    domain,
    origin: embedOrigin,
    bannerType: 'gdpr',
    regionMode: 'gdpr',
    preserveBannerSettings,
    planId,
  });

  // Step 5 — new unique JS snippet created on this direct paid-checkout path.
  // Only fire for a brand-new site (createSite returns an existing one on re-checkout/upgrade).
  if (site._created && (user.email || email)) {
    capturePosthog(env, ctx, {
      event: 'script_generated',
      distinctId: user.email || email,
      properties: {
        site_id: site.id,
        domain: site.domain,
        plan_tier: planId,
        ...(attributionPlatform ? { platform: attributionPlatform } : {}),
        ...(site.id ? { $groups: { site: String(site.id) } } : {}),
      },
    });
  }

  const trialAlreadyUsed = await getSiteTrialUsed(db, site.id);
  if (!trialAlreadyUsed && subscriptionStatus === 'trialing') {
    await markTrialUsed(db, site.id);
  }

  // Reuse existing license key on upgrade so the site key stays stable across plan changes.
  const existingSubForSite = await getSubscriptionByOrganization(db, organizationId).catch(() => null);
  const existingLicenseKey = existingSubForSite?.licenseKey ?? existingSubForSite?.licensekey ?? null;
  const licenseKey = existingLicenseKey || await generateUniqueLicenseKey(db);
  await saveSubscription(db, {
    organizationId,
    siteId: site.id,
    stripeSubscriptionId,
    stripeCustomerId,
    stripePriceId,
    planType: 'tier',
    planId,
    interval,
    status: subscriptionStatus,
    currentPeriodStart,
    currentPeriodEnd,
    licenseKey,
    amountCents: amountCents ?? null,
  });

  // Add customer to ClickUp on new paid checkout. The Stripe webhook only creates a
  // ClickUp task for the `checkout.session.completed` path; this direct (custom) checkout
  // flow bypasses that webhook, so we mirror the call here. Background via ctx.waitUntil
  // so checkout finalization isn't delayed; falls back to fire-and-forget if no ctx.
  // Deduped by Stripe subscription id so the customer.subscription.updated webhook
  // (which is the safety net for direct-checkout subscribers) doesn't add a duplicate.
  {
    const _clickup = (async () => {
      if (stripeSubscriptionId && await wasClickUpTaskCreated(env, stripeSubscriptionId)) return;
      const added = await addCustomerToClickUp(env, {
        email:          billingEmail || email || null,
        name:           user?.name || '',
        platform,
        plan:           planId || null,
        interval,
        domain,
        amountCents:    amountCents ?? null,
        currency:       'usd',
        subscriptionId: stripeSubscriptionId || null,
        customerId:     stripeCustomerId || null,
        isFirstPurchase: isNewUser,
      }).catch(() => false);
      if (added && stripeSubscriptionId) await markClickUpTaskCreated(env, stripeSubscriptionId);
    })();
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(_clickup);
  }

  // Store billingEmail and platformSiteId on Site
  const billingEmailToStore = billingEmail || null;
  const platformSiteIdToStore = wfSiteId || null;
  if (billingEmailToStore || platformSiteIdToStore) {
    const sets = [];
    const binds = [];
    if (billingEmailToStore) { sets.push(`billingEmail = ?${binds.length + 1}`); binds.push(billingEmailToStore); }
    if (platformSiteIdToStore) {
      const platformToStore = (String(platform || '').trim().toLowerCase()) || 'webflow';
      sets.push(`platformSiteId = COALESCE(platformSiteId, ?${binds.length + 1}), platform = COALESCE(platform, ?${binds.length + 2})`);
      binds.push(platformSiteIdToStore, platformToStore);
    }
    sets.push(`updatedAt = ?${binds.length + 1}`); binds.push(new Date().toISOString());
    binds.push(site.id);
    await db.prepare(`UPDATE Site SET ${sets.join(', ')} WHERE id = ?${binds.length}`).bind(...binds).run().catch(() => {});
  }

  // Store billingEmail on User so all future email lookups find it
  if (billingEmailToStore && organizationId) {
    db.prepare(
      'UPDATE User SET billingEmail = ?1, updatedAt = ?2 WHERE id = (SELECT userId FROM OrganizationMember WHERE organizationId = ?3 LIMIT 1)'
    ).bind(billingEmailToStore, new Date().toISOString(), organizationId).run().catch(() => {});
  }

  const session = await createSession(db, { userId: user.id });
  return { user, isNewUser, session, org, site };
}

/**
 * Merge paid-plan flags onto the platform's KV entry without changing existing fields.
 * - Webflow → WEBFLOW_AUTHENTICATION
 * - Framer  → AUTH_STORE_FRAMER
 *
 * Adds (or overwrites only these keys):
 *   webAppSiteId, userId, cdnScriptId, paid: true
 * Everything else in the existing KV value is preserved.
 */
async function persistPaidStatusToKv(env, { platform, platformSiteId, site, user, planId }) {
  if (!platformSiteId) return;
  const p = String(platform || '').toLowerCase();
  const kv = p === 'framer' ? env.AUTH_STORE_FRAMER : env.WEBFLOW_AUTHENTICATION;
  if (!kv) {
    console.warn('[CustomCheckout] KV binding missing for platform=%s', p || 'webflow');
    return;
  }

  try {
    let existing = null;
    try {
      const raw = await kv.get(platformSiteId);
      existing = raw ? JSON.parse(raw) : null;
    } catch (e) {
      console.warn('[CustomCheckout] KV get failed (treating as empty)', e?.message);
    }

    const newFields = {
      webAppSiteId: site.id,
      userId: user.id,
      cdnScriptId: site.cdnScriptId ?? site.cdnscriptid ?? null,
      paid: true,
      // Stamp the plan so the Webflow status endpoint can fall back to KV when the
      // D1 Subscription row isn't found (DB-first → KV-fallback).
      ...(planId ? { plan: planId } : {}),
    };
    const merged = existing && typeof existing === 'object'
      ? { ...existing, ...newFields }
      : newFields;

    await kv.put(platformSiteId, JSON.stringify(merged));
  } catch (e) {
    console.error('[CustomCheckout] persistPaidStatusToKv failed', e?.message);
  }
}

/**
 * Merge paid-plan flags onto the platform's KV entry without changing existing fields.
 * - Webflow → WEBFLOW_AUTHENTICATION
 * - Framer  → AUTH_STORE_FRAMER
 *
 * Adds (or overwrites only these keys):
 *   webAppSiteId, userId, cdnScriptId, paid: true
 * Everything else in the existing KV value is preserved.
 */
// async function persistPaidStatusToKv(env, { platform, platformSiteId, site, user }) {
//   if (!platformSiteId) return;
//   const p = String(platform || '').toLowerCase();
//   const kv = p === 'framer' ? env.AUTH_STORE_FRAMER : env.WEBFLOW_AUTHENTICATION;
//   if (!kv) {
//     console.warn('[CustomCheckout] KV binding missing for platform=%s', p || 'webflow');
//     return;
//   }

//   try {
//     let existing = null;
//     try {
//       const raw = await kv.get(platformSiteId);
//       existing = raw ? JSON.parse(raw) : null;
//     } catch (e) {
//       console.warn('[CustomCheckout] KV get failed (treating as empty)', e?.message);
//     }

//     const newFields = {
//       webAppSiteId: site.id,
//       userId: user.id,
//       cdnScriptId: site.cdnScriptId ?? site.cdnscriptid ?? null,
//       paid: true,
//     };
//     const merged = existing && typeof existing === 'object'
//       ? { ...existing, ...newFields }
//       : newFields;

//     await kv.put(platformSiteId, JSON.stringify(merged));
//     console.log('[CustomCheckout] paid-status KV updated', { platform: p || 'webflow', platformSiteId, mergedWithExisting: !!existing });
//   } catch (e) {
//     console.error('[CustomCheckout] persistPaidStatusToKv failed', e?.message);
//   }
// }

async function postCheckoutWebflowInject(env, { wfSiteId, site, request, user, billingEmail, planId }) {
  if (!wfSiteId || !env.WEBFLOW_AUTHENTICATION) {
    console.warn('[CustomCheckout] postCheckoutWebflowInject skipped: missing wfSiteId or WEBFLOW_AUTHENTICATION binding');
    return;
  }
  try {
    const kvRaw = await env.WEBFLOW_AUTHENTICATION.get(wfSiteId);
    if (!kvRaw) { console.warn('[CustomCheckout] no KV entry for wfSiteId=%s — skipping script inject', wfSiteId); return; }
    const kvEntry = JSON.parse(kvRaw);
    const accessToken = kvEntry.accessToken;
    if (!accessToken) { console.warn('[CustomCheckout] no accessToken in KV for wfSiteId=%s', wfSiteId); return; }

    const embedOrigin = canonicalEmbedOrigin(request, env);
    const scriptUrl = buildEmbedScriptUrl(embedOrigin, site.cdnScriptId)
      || `${new URL(request.url).origin}/consentbit/${site.cdnScriptId}/script.js`;

    // Updated app installs by manual copy-paste (KV stamped manualInstall:true at
    // free-register / banner save) — never auto-inject into the head or publish.
    const result = kvEntry.manualInstall === true
      ? { success: false, webflowScriptId: null }
      : await injectScriptIntoWebflowHead(wfSiteId, scriptUrl, accessToken, '[CustomCheckout]', kvEntry.webflowScriptId ?? null);

    // Update KV with webapp linkage flags
    const updatedKv = {
      ...kvEntry,
      webappSiteId: site.id,
      webappScriptUrl: scriptUrl,
      cdnScriptId: site.cdnScriptId,
      registeredThroughApp: true,
      isWebappMigrated: true,
      ...(result.webflowScriptId ? { webflowScriptId: result.webflowScriptId } : {}),
      ...(user?.email ? { email: user.email } : {}),
      ...(billingEmail ? { billingEmail } : {}),
      // Stamp the plan so the Webflow status endpoint's KV fallback can read it.
      ...(planId ? { plan: planId } : {}),
    };
    await env.WEBFLOW_AUTHENTICATION.put(wfSiteId, JSON.stringify(updatedKv));

    // Publish the Webflow site so the injected script goes live immediately
    if (result.success) {
      try {
        const WEBFLOW_API = 'https://api.webflow.com/v2';
        const pubHeaders = {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'accept-version': '1.0.0',
        };
        let customDomains = [];
        try {
          const siteInfoRes = await fetch(`${WEBFLOW_API}/sites/${wfSiteId}`, { headers: pubHeaders });
          if (siteInfoRes.ok) {
            const siteInfo = await siteInfoRes.json();
            customDomains = (siteInfo.customDomains || []).map(d => d.url || d.name).filter(Boolean);
          }
        } catch (_) {}
        const publishRes = await fetch(`${WEBFLOW_API}/sites/${wfSiteId}/publish`, {
          method: 'POST',
          headers: pubHeaders,
          body: JSON.stringify({ publishToWebflowSubdomain: true, customDomains }),
        });
        if (!publishRes.ok) {
          const err = await publishRes.text();
          console.warn('[CustomCheckout] postCheckoutWebflowInject Webflow publish failed status=%s body=%s', publishRes.status, err);
        } else {
        }
      } catch (publishErr) {
        console.warn('[CustomCheckout] postCheckoutWebflowInject Webflow publish error (non-fatal):', publishErr?.message);
      }
    }
  } catch (e) {
    console.error('[CustomCheckout] postCheckoutWebflowInject failed', e?.message, e?.stack);
  }
}

export async function handleCustomCheckout(request, env, ctx) {
  if (request.method !== 'POST') {
    console.warn('[CustomCheckout] rejected: method not POST');
    return Response.json({ success: false, error: 'Method not allowed' }, { status: 405 });
  }

  const secret = trimEnv(env.STRIPE_SECRET_KEY);
  const db = env.CONSENT_WEBAPP;


  if (!secret) {
    console.error('[CustomCheckout] STRIPE_SECRET_KEY not set');
    return Response.json({ success: false, error: 'Stripe not configured. Set STRIPE_SECRET_KEY.' }, { status: 503 });
  }
  if (!db) {
    console.error('[CustomCheckout] CONSENT_WEBAPP DB binding not set');
    return Response.json({ success: false, error: 'Database not available' }, { status: 503 });
  }

  let body;
  try {
    body = await request.json();
  } catch (err) {
    console.error('[CustomCheckout] invalid JSON body', err);
    return Response.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const email = (body.email || '').trim().toLowerCase();
  const rawDomain = (body.domain || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim();
  const siteName = (body.siteName || '').trim() || rawDomain;
  const planId = VALID_PLAN_IDS.includes(body.planId) ? body.planId : null;
  const interval = body.interval === 'yearly' ? 'yearly' : 'monthly';
  const paymentMethodId = (body.paymentMethodId || '').trim() || null;
  const subscriptionId = (body.subscriptionId || '').trim() || null;
  const wfSiteId = (body.wfSiteId || body.platformId || '').trim() || null;
  const billingEmail = (body.billingEmail || '').trim().toLowerCase() || null;
  const platform = ((body.platform || '').trim().toLowerCase()) || (wfSiteId ? 'webflow' : null);
  const confirmUpgrade = body.confirmUpgrade === true;
  const promotionCodeId = (body.promotionCodeId || '').trim() || null;

  if (!isValidEmail(email)) {
    console.warn('[CustomCheckout] validation failed: invalid email', email);
    return Response.json({ success: false, error: 'Valid email is required' }, { status: 400 });
  }
  if (!rawDomain) {
    console.warn('[CustomCheckout] validation failed: missing domain');
    return Response.json({ success: false, error: 'domain is required' }, { status: 400 });
  }
  if (!planId) {
    console.warn('[CustomCheckout] validation failed: invalid planId', body.planId);
    return Response.json({ success: false, error: 'planId must be basic, essential, or growth' }, { status: 400 });
  }
  if (!paymentMethodId && !subscriptionId) {
    console.warn('[CustomCheckout] validation failed: missing paymentMethodId or subscriptionId');
    return Response.json({ success: false, error: 'paymentMethodId (initial) or subscriptionId (after 3DS) is required' }, { status: 400 });
  }

  const priceId = getPriceId(env, planId, interval);
  if (!priceId) {
    const envKey = `STRIPE_PRICE_${planId.toUpperCase()}_${interval === 'yearly' ? 'YEARLY' : 'MONTHLY'}`;
    console.error('[CustomCheckout] missing price env', envKey);
    return Response.json({
      success: false,
      error: `Stripe price not configured. Set ${envKey} to a recurring price_ id.`,
    }, { status: 503 });
  }

  // ── Pre-payment domain check ───────────────────────────────────────────────
  // Run this before touching Stripe so we never charge for a domain conflict.
  let oldStripeSubscriptionId = null; // set when confirmUpgrade replaces an existing active sub
  if (!subscriptionId) { // skip on phase-2 (3DS confirm) — domain was already checked in phase-1
    const canonDomain = normalizeDomain(rawDomain);
    const existingSite = canonDomain
      ? await db.prepare('SELECT id, organizationId FROM Site WHERE domain = ?1').bind(canonDomain).first().catch(() => null)
      : null;
    if (existingSite) {
      let existingSub = null;
      // PER SITE, not per account. This used to ask getSubscriptionByOrganization, which
      // returns the ACCOUNT's newest active subscription — so buying a plan for site B found
      // site A's plan, declared 'this domain already has a plan', and then cancelled site A's
      // subscription as 'the old plan being replaced'. Verified in prod data 2026-09-18:
      // a Basic checkout on stunning-b9dafa killed stellar-123's Essential trial one second
      // later. getSubscriptionBySiteId returns only this site's active/trialing row, so a
      // renewal/replacement can only ever target the subscription of the site being bought.
      try { existingSub = await getSubscriptionBySiteId(db, existingSite.id); } catch { /* ignore */ }
      const existingStatus = String(existingSub?.status || '').toLowerCase();
      const isActive = existingStatus === 'active' || existingStatus === 'trialing';
      if (isActive) {
        // Check if the existing site belongs to the same user (by email)
        const ownerUser = await db.prepare(
          'SELECT u.email FROM User u JOIN OrganizationMember om ON om.userId = u.id WHERE om.organizationId = ?1 LIMIT 1'
        ).bind(existingSite.organizationId).first().catch(() => null);
        const isSameAccount = ownerUser?.email?.toLowerCase() === email.toLowerCase();

        if (!isSameAccount) {
          // Different account — block completely, no upgrade allowed
          return Response.json({
            success: false,
            code: 'DOMAIN_TAKEN',
            canUpgrade: false,
            message: `This domain is already registered and active under a different account. Please contact support if you believe this is an error.`,
          }, { status: 409 });
        }

        // Same account — offer upgrade
        if (!confirmUpgrade) {
          return Response.json({
            success: false,
            code: 'DOMAIN_EXISTS',
            canUpgrade: true,
            existingPlan: existingSub?.planId || 'unknown',
            existingSiteId: existingSite.id,
            message: `This domain already has an active ${existingSub?.planId || ''} plan on your account. Set confirmUpgrade: true to upgrade it.`,
          }, { status: 409 });
        }
        // confirmUpgrade === true → remember the old subscription so we can cancel
        // it once the new (upgraded) subscription is live — avoids double-billing.
        oldStripeSubscriptionId = existingSub?.stripeSubscriptionId ?? existingSub?.stripesubscriptionid ?? null;
      }
    }
  }

  const hasBrevoConfig = Boolean(env.BREVO_API_KEY);
  const cookieFlags = hasBrevoConfig
    ? 'Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000'
    : 'Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000';

  // ── Phase 2: subscription already created, confirm provisioning after 3DS ──
  if (subscriptionId) {
    const subRes = await fetch(`https://api.stripe.com/v1/subscriptions/${subscriptionId}`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    const sub = await subRes.json();
    if (sub.error) {
      return Response.json({ success: false, error: sub.error.message || 'Subscription not found' }, { status: 400 });
    }
    if (sub.status !== 'active' && sub.status !== 'trialing') {
      return Response.json({
        success: false,
        error: `Payment not yet confirmed. Subscription status: ${sub.status}. Complete the 3D Secure step first.`,
      }, { status: 402 });
    }
    try {
      const { user, isNewUser, session, site, org } = await provisionAccount(db, env, request, ctx, {
        email,
        preserveBannerSettings: !!oldStripeSubscriptionId,
        domain: rawDomain,
        siteName,
        planId,
        interval,
        stripeSubscriptionId: subscriptionId,
        stripeCustomerId: sub.customer,
        stripePriceId: sub.items?.data?.[0]?.price?.id || priceId,
        subscriptionStatus: sub.status,
        currentPeriodStart: toTimestamp(periodStartOf(sub)),
        currentPeriodEnd: toTimestamp(periodEndOf(sub)),
        amountCents: sub.items?.data?.[0]?.price?.unit_amount ?? null,
        billingEmail,
        wfSiteId,
        platform,
      });
      if (wfSiteId && platform === 'webflow') postCheckoutWebflowInject(env, { wfSiteId, site, request, user, billingEmail, planId }).catch(e => console.error('[CustomCheckout] postCheckoutWebflowInject outer error', e?.message));
      if (platform && wfSiteId) persistPaidStatusToKv(env, { platform, platformSiteId: wfSiteId, site, user, planId }).catch(() => {});
      // Upgrade path: cancel the OLD subscription now that the new (upgraded) one is live.
      if (oldStripeSubscriptionId) {
        const _p = cancelOldStripeSubscription(secret, oldStripeSubscriptionId, sub?.id, db);
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(_p); else await _p.catch(() => {});
      }
      const _orgId = org?.id ?? org?.organizationId;
      let _emailTo = billingEmail || email;
      let _emailSource = billingEmail ? 'checkout-billingEmail' : 'account-email';
      if (_orgId) {
        try {
          const _userRow = await db.prepare(
            'SELECT u.billingEmail FROM User u JOIN OrganizationMember om ON om.userId = u.id WHERE om.organizationId = ?1 LIMIT 1'
          ).bind(_orgId).first();
          if (_userRow?.billingEmail) { _emailTo = _userRow.billingEmail; _emailSource = 'user.billingEmail'; }
        } catch (e) { /* fall back to billingEmail || email */ }
      }
      const _invoiceData = await fetchStripeInvoice(secret, subscriptionId || sub?.id, interval);
      sendPaidPlanEmail(env, ctx, { to: _emailTo, name: '', domain: rawDomain, planName: planId, invoice: _invoiceData });
      // Team Admins of this site get the billing notice too.
      copyEmailToAdmins(db, ctx, { siteId: site?.id, organizationId: _orgId }, [_emailTo, email], (a) =>
        sendPaidPlanEmail(env, ctx, { to: a.email, name: a.name || '', domain: rawDomain, planName: planId, invoice: _invoiceData }));
      capturePosthog(env, ctx, {
        event: 'subscription_activated',
        distinctId: user.email || email,
        properties: {
          status: sub.status,
          platform: platform || null,
          plan: planId,
          plan_tier: planId,
          interval,
          billing_cycle: /^(year|annual)/i.test(String(interval)) ? 'annual' : 'monthly',
          ...(typeof sub.items?.data?.[0]?.price?.unit_amount === 'number' ? { price: sub.items.data[0].price.unit_amount / 100 } : {}),
          currency: (sub.items?.data?.[0]?.price?.currency || 'usd').toUpperCase(),
          domain: rawDomain,
          siteId: site.id,
          subscriptionId,
          isNewUser,
          phase: '3ds_confirm',
        },
      });
      return Response.json(
        { success: true, provisioned: true, isNewUser, user: { id: user.id, email: user.email, name: user.name }, siteId: site.id, subscriptionId },
        { status: 200, headers: { 'Content-Type': 'application/json', 'Set-Cookie': `sid=${session.id}; ${cookieFlags}` } },
      );
    } catch (e) {
      if (e.code === 'DOMAIN_EXISTS') {
        return Response.json({ success: false, error: 'This domain is already registered to an active account.' }, { status: 409 });
      }
      console.error('[CustomCheckout] provisioning error (phase 2)', e);
      return Response.json({ success: false, error: 'Account setup failed after payment. Contact support with your email.' }, { status: 500 });
    }
  }

  // ── Phase 1: create customer + subscription ────────────────────────────────
  // Fire plan_selected once the user has chosen a plan and is starting the paid
  // checkout (distinct id = email). Not fired on the phase-2 3DS re-post above,
  // so a single checkout emits it exactly once.
  capturePosthog(env, ctx, {
    event: 'plan_selected',
    distinctId: email,
    properties: {
      plan_tier: planId,
      billing_cycle: /^(year|annual)/i.test(String(interval)) ? 'annual' : 'monthly',
      interval,
      platform: platform || null,
      domain: rawDomain,
    },
  });

  let customerId;
  try {
    customerId = await findOrCreateStripeCustomer(secret, email, paymentMethodId);
  } catch (e) {
    console.error('[CustomCheckout] findOrCreateStripeCustomer failed', e);
    return Response.json({ success: false, error: e.message || 'Failed to set up payment method' }, { status: 400 });
  }

  // Populate the customer's invoice default — findOrCreateStripeCustomer only attaches the
  // card. It is what Stripe's billing portal shows and edits, and the baseline a future
  // customer.updated re-pin needs. Best effort; does not touch the subscription pin.
  await setCustomerDefaultCard(secret, customerId, paymentMethodId);

  const subParams = new URLSearchParams();
  subParams.set('customer', customerId);
  subParams.set('items[0][price]', priceId);
  subParams.set('items[0][quantity]', '1');
  // The checkout pages confirm with confirmCardPayment(clientSecret) and no card argument, so
  // the card must be on the subscription's payment intent. Note this pin can never be cleared
  // afterwards — see services/stripeCardPin.js.
  subParams.set('default_payment_method', paymentMethodId);
  subParams.set('payment_behavior', 'default_incomplete');
  // Must stay 'on_subscription': "Stripe updates subscription.default_payment_method when
  // payment succeeds". Because the pin cannot be removed, this is what moves it onto a new
  // card once that card successfully pays an invoice. 'off' would leave renewals charging the
  // original card forever.
  subParams.set('payment_settings[save_default_payment_method]', 'on_subscription');
  subParams.set('expand[]', 'latest_invoice.payment_intent');
  // Previously granted unconditionally — every checkout through this path got a 14-day trial,
  // including a returning customer renewing a cancelled/deleted subscription on the same
  // domain. The Site row is not resolved yet at this point, so check by domain: a brand-new
  // domain has no history and stays eligible; a returning one does not.
  const trialIneligible = await isSiteTrialIneligible(db, { domain: rawDomain }, env).catch((e) => {
    // Fail closed toward NO trial — an error here must not hand out free time.
    console.warn('[CustomCheckout] trial eligibility check failed, withholding trial:', e?.message);
    return true;
  });
  if (!trialIneligible) {
    subParams.set('trial_period_days', '14');
  }
  flowLog(env, 'trial', trialIneligible ? 'withheld' : 'granted', { path: 'custom-checkout', domain: rawDomain, planId, interval });
  // Store context in metadata so the webhook or phase-2 call can reference it
  subParams.set('metadata[source]', 'custom_checkout');
  subParams.set('metadata[email]', email);
  subParams.set('metadata[domain]', rawDomain);
  subParams.set('metadata[siteName]', siteName);
  subParams.set('metadata[planId]', planId);
  subParams.set('metadata[interval]', interval);
  if (wfSiteId) {
    subParams.set('metadata[platformId]', wfSiteId);
    subParams.set('metadata[platform]', 'webflow');
  }
  if (billingEmail) subParams.set('metadata[billingEmail]', billingEmail);

  // ── Apply promotion code (optional) ────────────────────────────────────────
  // Re-validate server-side — never trust the client's claim.
  if (promotionCodeId) {
    try {
      const verifyRes = await fetch(
        `https://api.stripe.com/v1/promotion_codes/${promotionCodeId}`,
        { headers: { Authorization: `Bearer ${secret}` } },
      );
      const verify = await verifyRes.json();
      if (verify.error || !verify.active) {
        return Response.json({ success: false, error: 'Promotion code is no longer valid' }, { status: 400 });
      }
      const eoyBlock = await eoyCodeDeniedReason(db, verify.code, email, interval);
      if (eoyBlock || !isPromoAllowedForEmail(verify, email, interval)) {
        console.warn('[CustomCheckout] promo restricted to another account', { code: verify.code, email });
        return Response.json({ success: false, error: eoyBlock || promoNotAllowedMessage(verify, email, interval) }, { status: 400 });
      }
      subParams.set('discounts[0][promotion_code]', promotionCodeId);
      subParams.set('metadata[promotionCode]', verify.code || '');
    } catch (e) {
      console.error('[CustomCheckout] promotion code verify failed', e?.message);
      return Response.json({ success: false, error: 'Promotion code validation failed' }, { status: 400 });
    }
  }

  const subRes = await fetch('https://api.stripe.com/v1/subscriptions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: subParams.toString(),
  });
  const sub = await subRes.json();

  if (sub.error) {
    console.error('[CustomCheckout] Stripe subscription create failed', sub.error);
    return Response.json({ success: false, error: sub.error.message || 'Failed to create subscription' }, { status: 400 });
  }

  const subStatus = sub.status;
  const paymentIntent = sub.latest_invoice?.payment_intent;

  // Payment succeeded immediately (trial start or card charged without 3DS)
  if (subStatus === 'active' || subStatus === 'trialing') {
    try {
      const { user, isNewUser, session, site, org } = await provisionAccount(db, env, request, ctx, {
        email,
        preserveBannerSettings: !!oldStripeSubscriptionId,
        domain: rawDomain,
        siteName,
        planId,
        interval,
        stripeSubscriptionId: sub.id,
        stripeCustomerId: customerId,
        stripePriceId: sub.items?.data?.[0]?.price?.id || priceId,
        subscriptionStatus: subStatus,
        currentPeriodStart: toTimestamp(periodStartOf(sub)),
        currentPeriodEnd: toTimestamp(periodEndOf(sub)),
        amountCents: sub.items?.data?.[0]?.price?.unit_amount ?? null,
        billingEmail,
        wfSiteId,
        platform,
      });
      if (wfSiteId && platform === 'webflow') postCheckoutWebflowInject(env, { wfSiteId, site, request, user, billingEmail, planId }).catch(e => console.error('[CustomCheckout] postCheckoutWebflowInject outer error', e?.message));
      if (platform && wfSiteId) persistPaidStatusToKv(env, { platform, platformSiteId: wfSiteId, site, user, planId }).catch(() => {});
      // Upgrade path: cancel the OLD subscription now that the new (upgraded) one is live.
      if (oldStripeSubscriptionId) {
        const _p = cancelOldStripeSubscription(secret, oldStripeSubscriptionId, sub?.id, db);
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(_p); else await _p.catch(() => {});
      }
      const _orgId = org?.id ?? org?.organizationId;
      let _emailTo = billingEmail || email;
      let _emailSource = billingEmail ? 'checkout-billingEmail' : 'account-email';
      if (_orgId) {
        try {
          const _userRow = await db.prepare(
            'SELECT u.billingEmail FROM User u JOIN OrganizationMember om ON om.userId = u.id WHERE om.organizationId = ?1 LIMIT 1'
          ).bind(_orgId).first();
          if (_userRow?.billingEmail) { _emailTo = _userRow.billingEmail; _emailSource = 'user.billingEmail'; }
        } catch (e) { /* fall back to billingEmail || email */ }
      }
      const _invoiceData = await fetchStripeInvoice(secret, subscriptionId || sub?.id, interval);
      sendPaidPlanEmail(env, ctx, { to: _emailTo, name: '', domain: rawDomain, planName: planId, invoice: _invoiceData });
      // Team Admins of this site get the billing notice too.
      copyEmailToAdmins(db, ctx, { siteId: site?.id, organizationId: _orgId }, [_emailTo, email], (a) =>
        sendPaidPlanEmail(env, ctx, { to: a.email, name: a.name || '', domain: rawDomain, planName: planId, invoice: _invoiceData }));
      capturePosthog(env, ctx, {
        event: 'subscription_activated',
        distinctId: user.email || email,
        properties: {
          status: subStatus,
          platform: platform || null,
          plan: planId,
          plan_tier: planId,
          interval,
          billing_cycle: /^(year|annual)/i.test(String(interval)) ? 'annual' : 'monthly',
          ...(typeof sub.items?.data?.[0]?.price?.unit_amount === 'number' ? { price: sub.items.data[0].price.unit_amount / 100 } : {}),
          currency: (sub.items?.data?.[0]?.price?.currency || 'usd').toUpperCase(),
          domain: rawDomain,
          siteId: site.id,
          subscriptionId: sub.id,
          isNewUser,
          phase: 'immediate',
        },
      });
      return Response.json(
        { success: true, provisioned: true, isNewUser, user: { id: user.id, email: user.email, name: user.name }, siteId: site.id, subscriptionId: sub.id },
        { status: 201, headers: { 'Content-Type': 'application/json', 'Set-Cookie': `sid=${session.id}; ${cookieFlags}` } },
      );
    } catch (e) {
      if (e.code === 'DOMAIN_EXISTS') {
        return Response.json({ success: false, error: 'This domain is already registered to an active account.' }, { status: 409 });
      }
      console.error('[CustomCheckout] provisioning error (phase 1)', e);
      return Response.json({ success: false, error: 'Payment succeeded but account setup failed. Contact support.' }, { status: 500 });
    }
  }

  // Payment needs the browser — return clientSecret for the frontend to confirm.
  //
  // `requires_confirmation` is the NORMAL state for an immediate charge here: with
  // payment_behavior='default_incomplete' Stripe never confirms the PaymentIntent itself,
  // and because default_payment_method is set the card is already attached, so the PI
  // waits for confirmation. The checkout pages call confirmCardPayment(clientSecret) with
  // no card argument (see the note above subParams), which confirms with that card.
  //
  // This case was missing because until 2026-09-17 every checkout on this path got a
  // 14-day trial — `trialing`, nothing to pay — so the immediate-charge branch never ran.
  // Withholding the trial from returning sites (isSiteTrialIneligible) made it run for
  // the first time, and every returning customer then got a 400 "Unexpected subscription
  // status: incomplete" and could not pay. Logged 2026-09-18.
  if (
    paymentIntent?.status === 'requires_action' ||
    paymentIntent?.status === 'requires_payment_method' ||
    paymentIntent?.status === 'requires_confirmation'
  ) {
    return Response.json({
      success: true,
      requiresAction: true,
      clientSecret: paymentIntent.client_secret,
      subscriptionId: sub.id,
    });
  }

  console.error('[CustomCheckout] unexpected status', { subStatus, piStatus: paymentIntent?.status, sub });
  return Response.json({ success: false, error: `Unexpected subscription status: ${subStatus}` }, { status: 400 });
}

/**
 * Best-effort identification of who is asking, for per-customer promo restrictions.
 * Prefers the logged-in session; falls back to an ?email= hint from the embedded
 * (Webflow/Framer) apps, which have no session cookie on this origin. The hint is
 * advisory only — checkout re-checks against the account that actually pays.
 */
async function resolveCallerEmail(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(/(?:^|;\s*)sid=([^;]+)/);
  try {
    if (m && env.CONSENT_WEBAPP) {
      const session = await getSessionById(env.CONSENT_WEBAPP, m[1].trim());
      if (session) {
        const user = await getUserById(env.CONSENT_WEBAPP, session.userId ?? session.user_id);
        if (user?.email) return String(user.email).trim().toLowerCase();
      }
    }
  } catch (e) {
    console.warn('[ValidateCoupon] session lookup failed', e?.message);
  }
  const hint = (new URL(request.url).searchParams.get('email') || '').trim().toLowerCase();
  return hint || null;
}

// GET /api/validate-coupon?code=<customer-facing code>
//
// Looks up an active Stripe promotion code by its customer-facing string and
// returns the underlying promo_xxx id + the coupon's discount details so the
// frontend can show "Coupon X — −20%" and re-send the promotionCodeId on
// checkout. Server-side re-validates the code before applying.
export async function handleValidateCoupon(request, env) {

  const secret = trimEnv(env.STRIPE_SECRET_KEY);
  if (!secret) {
    console.error('[ValidateCoupon] STRIPE_SECRET_KEY not set on worker — cannot validate');
    return Response.json({ valid: false, error: 'Stripe not configured' }, { status: 503 });
  }

  const url = new URL(request.url);
  const code = (url.searchParams.get('code') || '').trim();
  if (!code) {
    console.warn('[ValidateCoupon] no code provided');
    return Response.json({ valid: false, error: 'code required' }, { status: 400 });
  }

  // Billing interval the customer is looking at (optional; older clients omit it).
  const rawInterval = (url.searchParams.get('interval') || '').trim().toLowerCase();
  const reqInterval = rawInterval === 'yearly' || rawInterval === 'monthly' ? rawInterval : null;

  let promo = null;
  try {
    // Promotion codes don't support /search — use the list endpoint with `code` filter.
    // `code` is case-insensitive in Stripe's list filter.
    const params = new URLSearchParams({
      code,
      active: 'true',
      limit: '1',
    });
    const res = await fetch(
      `https://api.stripe.com/v1/promotion_codes?${params.toString()}`,
      { headers: { Authorization: `Bearer ${secret}` } },
    );
    const data = await res.json();
    if (data?.error) {
      console.warn('[ValidateCoupon] Stripe list error', data.error?.message);
      return Response.json({ valid: false, error: data.error.message || 'Coupon lookup failed' }, { status: 400 });
    }
    promo = data?.data?.[0];
  } catch (e) {
    console.error('[ValidateCoupon] fetch failed', e?.message);
    return Response.json({ valid: false, error: 'Coupon lookup failed' }, { status: 500 });
  }

  if (!promo || !promo.active) {
    return Response.json({ valid: false, error: 'Invalid or expired code' }, { status: 200 });
  }

  // Per-customer promo restrictions (see services/promoRestrictions.js).
  // Only costs a DB lookup for codes that are actually restricted.
  if (isRestrictedCode(promo.code) || isEmailBoundPromo(promo)) {
    const callerEmail = await resolveCallerEmail(request, env);
    // Email-bound codes: this is only a preview. With no signed-in caller the real check
    // happens at checkout (handleCustomCheckout), so don't block the preview here.
    const previewOnly = isEmailBoundPromo(promo) && !isRestrictedCode(promo.code) && !callerEmail;
    if (!previewOnly && !isPromoAllowedForEmail(promo, callerEmail, reqInterval)) {
      console.warn('[ValidateCoupon] restricted code denied', { code: promo.code, callerEmail, reqInterval });
      return Response.json({ valid: false, error: promoNotAllowedMessage(promo, callerEmail, reqInterval) }, { status: 200 });
    }
  }

  // Issued personal codes (Eoy26Code table): only the email they were issued to may use them,
  // whatever the Stripe metadata says. A signed-in caller is judged here; a guest is judged at payment.
  {
    const eoyCaller = await resolveCallerEmail(request, env);
    if (eoyCaller) {
      const eoyBlock = await eoyCodeDeniedReason(env.CONSENT_WEBAPP, promo.code, eoyCaller, reqInterval);
      if (eoyBlock) return Response.json({ valid: false, error: eoyBlock }, { status: 200 });
    }
  }

  // Billing type of a personal code: Stripe metadata first, else the Eoy26Code row it was issued from
  // (codes minted without metadata.billing would otherwise look valid on either interval).
  let d1CodeBilling = '';
  try {
    if (env.CONSENT_WEBAPP && /^EOY-/i.test(String(promo?.code || ''))) {
      const row = await env.CONSENT_WEBAPP.prepare('SELECT plan FROM Eoy26Code WHERE code = ? COLLATE NOCASE LIMIT 1').bind(String(promo.code).trim()).first();
      const pl = String(row?.plan || '').trim().toLowerCase();
      if (pl === 'monthly' || pl === 'yearly') d1CodeBilling = pl;
    }
  } catch (e) { console.warn('[ValidateCoupon] Eoy26Code billing lookup failed', e?.message); }

  // Billing-interval lock (monthly code on a yearly plan and vice-versa). Applies even to a
  // preview with no known caller: the interval needs no identity to be judged.
  {
    const lockedTo = String(promo?.metadata?.billing || promo?.metadata?.plan_type || d1CodeBilling || '').trim().toLowerCase();
    if (lockedTo && reqInterval && lockedTo !== reqInterval) {
      const word = lockedTo === 'yearly' ? 'Yearly' : lockedTo === 'monthly' ? 'Monthly' : lockedTo;
      return Response.json({
        valid: false,
        error: `This code is for ${word.toLowerCase()} plans only.`,
      }, { status: 200 });
    }
  }

  const c = promo.coupon || {};
  return Response.json({
    valid: true,
    promotionCodeId: promo.id,           // promo_xxx — send back on checkout
    couponId: c.id || null,              // coupon_xxx — required by frontend as fallback
    code: promo.code,
    name: c.name || promo.code,
    percentOff: c.percent_off ?? null,
    amountOff: c.amount_off ?? null,     // in cents
    currency: c.currency || 'usd',
    duration: c.duration,                // 'once' | 'repeating' | 'forever'
    durationInMonths: c.duration_in_months ?? null,
    // Personal campaign codes only work on one billing type ('monthly' | 'yearly'); null = either.
    billing: (() => {
      const b = String(promo?.metadata?.billing || promo?.metadata?.plan_type || d1CodeBilling || '').trim().toLowerCase();
      return b === 'monthly' || b === 'yearly' ? b : null;
    })(),
  });
}
