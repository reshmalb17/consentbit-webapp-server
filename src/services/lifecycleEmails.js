// src/services/lifecycleEmails.js
//
// Who gets the cancellation and script-removed emails, and when. The wording of
// both emails is in services/email.js (sendCancellationEmail, sendScriptRemovedEmail).
//
//   notifySubscriptionCancelled  cancel pressed in the Webflow app or the Framer
//                                plugin. The web app's own cancel button already
//                                sends this email from handlers/cancelSubscription.js.
//   notifyScriptRemoved          the daily check after a plan has ended
//                                (services/subscriptionEndSweep.js) found the page
//                                loading without the ConsentBit script. Once per site.
//
// Neither function throws: an email problem must not fail a cancel or the sweep.

import { sendCancellationEmail, sendScriptRemovedEmail } from './email.js';
import { listAdminRecipientsFor } from './team.js';
import { marketingPrefFor, firstNameOf } from './marketingSequence.js';

/** Longest a cancel request waits for the email provider before answering. */
const SEND_WAIT_MS = 4000;

const norm = (e) => String(e || '').trim().toLowerCase();

/** Account owner, or the first member when the account has no owner set. */
async function findAccountContact(db, organizationId) {
  if (!organizationId) return null;
  const owner = await db
    .prepare('SELECT u.email, u.name FROM Organization o JOIN User u ON u.id = o.ownerUserId WHERE o.id = ?1 LIMIT 1')
    .bind(organizationId)
    .first()
    .catch(() => null);
  if (owner?.email) return owner;
  return db
    .prepare('SELECT u.email, u.name FROM User u JOIN OrganizationMember om ON om.userId = u.id WHERE om.organizationId = ?1 LIMIT 1')
    .bind(organizationId)
    .first()
    .catch(() => null);
}

/** Owner first, then the site's Admins, without repeats. */
async function listRecipients(db, { siteId, organizationId }) {
  const out = [];
  const seen = new Set();
  const add = (r) => {
    const email = norm(r?.email);
    if (!email || seen.has(email)) return;
    seen.add(email);
    out.push({ email, name: r.name || '' });
  };
  add(await findAccountContact(db, organizationId));
  for (const a of await listAdminRecipientsFor(db, { siteId, organizationId })) add(a);
  return out;
}

function capped(promises, ms) {
  return Promise.race([
    Promise.allSettled(promises),
    new Promise((resolve) => setTimeout(resolve, ms)),
  ]);
}

/**
 * Cancellation email for a cancel made in the Webflow app or the Framer plugin.
 * @param {{ siteId?: string|null, organizationId?: string|null }} target
 */
export async function notifySubscriptionCancelled(env, db, target = {}) {
  try {
    const recipients = await listRecipients(db, target);
    if (!recipients.length) {
      console.warn('[lifecycleEmails] cancellation: nobody to email', target);
      return 0;
    }
    await capped(recipients.map((r) => sendCancellationEmail(env, null, { to: r.email, name: r.name })), SEND_WAIT_MS);
    return recipients.length;
  } catch (err) {
    console.warn('[lifecycleEmails] cancellation email failed (non-fatal)', err?.message || err);
    return 0;
  }
}

/**
 * Script-removed email for one site. Sent once per site: the claim on
 * Site.scriptRemovedEmailAt decides who may send, so two overlapping sweep
 * ticks cannot both email.
 * @param {{ id: string, organizationId?: string|null, domain?: string|null, customDomain?: string|null }} site
 */
export async function notifyScriptRemoved(env, db, site) {
  try {
    if (!site?.id) return 0;
    const claim = await db
      .prepare('UPDATE Site SET scriptRemovedEmailAt = ?1 WHERE id = ?2 AND scriptRemovedEmailAt IS NULL')
      .bind(new Date().toISOString(), site.id)
      .run();
    if (!claim?.meta?.changes) return 0;

    const organizationId = site.organizationId ?? site.organizationid ?? null;
    const recipients = await listRecipients(db, { siteId: site.id, organizationId });
    if (!recipients.length) {
      console.warn('[lifecycleEmails] script removed: nobody to email', { siteId: site.id });
      return 0;
    }
    const domain = site.customDomain || site.customdomain || site.domain || '';
    // First email of marketing Sequence 5: carries an unsubscribe link and is not
    // sent to an address that already unsubscribed from marketing emails.
    let sent = 0;
    await Promise.allSettled(
      recipients.map(async (r) => {
        const pref = await marketingPrefFor(env, db, r.email).catch(() => null);
        if (pref?.unsubscribed) return;
        sent++;
        await sendScriptRemovedEmail(env, null, {
          to: r.email,
          name: firstNameOf(r.name) || undefined,
          domain,
          unsubscribeUrl: pref?.unsubscribeUrl,
        });
      }),
    );
    return sent;
  } catch (err) {
    console.warn('[lifecycleEmails] script-removed email failed (non-fatal)', err?.message || err);
    return 0;
  }
}
