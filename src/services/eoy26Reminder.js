// src/services/eoy26Reminder.js — "your End of Year offer is still waiting" reminder.
//
// Every REMIND_EVERY_DAYS (5) days after a personal EOY code email went out (Eoy26Code.emailSentAt),
// and again every 5 days after each reminder, a lead who has NOT redeemed any of their codes gets a
// reminder for that code, until the sale (and so the code) ends. Monthly and yearly codes are separate
// emails (each with its own code and discount), tracked per code row in Eoy26Code.reminderSentAt
// (= when the LAST reminder went out, or "skipped:<reason>" = never again), which the admin EOY
// Leads tab shows as "Reminder sent".
//
// Flag EOY26_REMINDER: "off" (default, no-op), "dry-run" (logs who would be emailed, sends
// nothing, writes nothing) or "on". Test and production share one D1, so turn it on in ONE
// worker only (production), like MARKETING_SEQUENCE.
//
// Sent from REMIND_EVERY_DAYS after the code email (then after each reminder) up to the sale end
// (Jan 10), never after it. Leads whose code email was
// not recorded (emailSentAt NULL) never get a reminder.
//
// Columns are added by hand: scripts/eoy26-redemption-columns.sql (reminderSentAt). Until then
// this only warns. Nothing is sent after the sale ends.
//
// Config: EOY26_REMINDER_URL optional, the "Complete your purchase" link
//         (default https://accounts.consentbit.com). EOY26_FROM_EMAIL / EOY26_FROM_NAME as in
//         handlers/eoy26Code.js.

import { sendBrevoEmail, isEmailMuted } from './email.js';
import { ensureMarketingTables, marketingPrefFor, firstNameOf } from './marketingSequence.js';

/** The pass starts at this hour (UTC). */
const RUN_HOUR_UTC = 10;
/** A reminder goes out this many days after the code email, then again this many days after each
 *  reminder. There is no late cut-off: it is still sent any day until the sale ends
 *  (SALE_ENDS_AT, 2027-01-10), so a missed day is always made up. */
const REMIND_EVERY_DAYS = 5;
const DUE_MAX_DAYS = 120; // only a safety bound on the query; the real limit is SALE_ENDS_AT
/** Leads handled per cron tick (the cron runs every minute). */
const PER_TICK = 15;
const DRY_RUN_LIMIT = 200;
/** Same instant as handlers/eoy26Offer.js: sale ends 2027-01-10 23:59:59 PST. */
const SALE_ENDS_AT = Date.parse('2027-01-10T23:59:59-08:00');

const DEFAULT_LINK = 'https://accounts.consentbit.com';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (e) => String(e || '').trim().toLowerCase();

export function reminderMode(env) {
  const v = String(env?.EOY26_REMINDER || 'off').trim().toLowerCase();
  return v === 'on' || v === 'dry-run' ? v : 'off';
}

function daysAgo(now, n) {
  return new Date(now.getTime() - n * 86400000).toISOString().slice(0, 10);
}

/** Subject + bodies for one lead. `codes` = [{ billing: 'monthly' | 'yearly', code }]. */
export function buildReminderEmail(env, { firstName, codes, unsubscribeUrl }) {
  const subject = 'Your End of Year offer is still waiting! 🎁';
  const link = String(env?.EOY26_REMINDER_URL || '').trim() || DEFAULT_LINK;
  const hello = `Hi ${firstName || 'there'},`;
  const intro = [
    "You claimed your exclusive End of Year offer, but it looks like you haven't completed your purchase just yet!",
    "Don't let your savings go to waste. Your exclusive discount is still waiting for you.",
    "Here's a quick reminder:",
  ];
  const one = codes.length === 1;
  const codeLines = codes.map((c) => ({
    label: one ? 'Your coupon code' : `Your ${c.billing} coupon code`,
    code: c.code,
  }));
  const only = one ? codes[0] : null;
  const discount = only ? (only.billing === 'yearly' ? '25% off yearly plans' : '15% off monthly plans') : 'Up to 25% off';
  const details = [
    ['Your discount', discount],
    ['Your offer', 'Available for all ConsentBit plans.'],
  ];
  const outro = [
    "Whether you're managing one website or multiple domains, now is a great time to get the right consent management solution at a better price.",
    'Ready to make it official?',
  ];
  const close = 'Make this year-end count with simpler, smarter consent management.';
  const p = (t) => `<p style="margin:0 0 16px;color:#374151;font-size:15px;line-height:1.6;">${esc(t)}</p>`;

  // Same design as the code email (handlers/eoy26Code.js buildCodeEmailHtml): navy header, hero, ticket, footer.
  const base = String(env?.EOY26_EMAIL_ASSET_BASE || 'https://accounts.consentbit.com/email').replace(/\/+$/, '');
  const FS = "'DM Sans', Arial, Helvetica, sans-serif";
  const HS = "'Funnel Display', 'Segoe UI', Arial, Helvetica, sans-serif";
  const bp = (t, last) => '<p style="margin:0 0 ' + (last ? 0 : 18) + 'px;">' + esc(t) + '</p>';
  const codeBox = codes.map((c) => '<p style="margin:0 0 8px;font-size:12px;color:#555555;text-transform:uppercase;letter-spacing:1px;">&#127873; ' + (one ? 'Your coupon code' : (c.billing === 'yearly' ? 'Yearly' : 'Monthly') + ' coupon code') + '</p><p style="margin:0 0 ' + (c === codes[codes.length - 1] ? 0 : 16) + 'px;font-family:' + HS + ';font-size:26px;font-weight:700;color:#02040C;letter-spacing:1px;">' + esc(c.code) + '</p>').join('');
  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>Your End of Year offer is still waiting</title>
<link href="https://fonts.googleapis.com/css2?family=Funnel+Display:wght@500;600;700&family=DM+Sans:wght@400;500;700&display=swap" rel="stylesheet">
<style>
  body{margin:0;padding:0;width:100%!important;-webkit-text-size-adjust:100%}
  table{border-collapse:collapse}
  img{border:0;outline:none;text-decoration:none;display:block}
  a{text-decoration:none}
  @media screen and (max-width:620px){.container{width:100%!important}.px{padding-left:24px!important;padding-right:24px!important}.ticket-cell{display:block!important;width:100%!important;border-left:0!important;border-top:1px solid #2A3566!important;padding:20px 24px!important;box-sizing:border-box!important}.ticket-cell.first{border-top:0!important}.h1{font-size:34px!important;line-height:40px!important}}
</style></head>
<body style="margin:0;padding:0;background-color:#EEF2F8;">
<div style="display:none;max-height:0;overflow:hidden;font-size:1px;line-height:1px;color:#EEF2F8;opacity:0;">Your exclusive discount is still waiting for you.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#EEF2F8" style="background-color:#EEF2F8;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" class="container" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;">
  <tr><td bgcolor="#0A0F2C" style="background-color:#0A0F2C;border-radius:20px 20px 0 0;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td class="px" style="padding:28px 40px 8px;"><a href="https://www.consentbit.com/"><img src="${base}/consentbit-logo-light.png?v=2" width="176" height="22" alt="ConsentBit" style="width:176px;height:22px;"></a></td></tr>
      <tr><td class="px" align="center" style="padding:28px 40px 0;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #2F3B70;border-radius:999px;"><tr><td valign="middle" style="padding:8px 0 8px 16px;line-height:0;font-size:0;"><img src="${base}/snowflake.png" width="13" height="14" alt="" style="display:block;width:13px;height:14px;border:0;"></td><td valign="middle" style="padding:8px 16px 8px 9px;font-family:${FS};font-size:12px;line-height:14px;font-weight:700;letter-spacing:2.5px;color:#FFFFFF;white-space:nowrap;">END OF YEAR SALE</td></tr></table>
      </td></tr>
      <tr><td class="px h1" align="center" style="padding:20px 48px 0;font-family:${HS};font-size:44px;line-height:50px;font-weight:600;letter-spacing:-1px;color:#FFFFFF;">Your offer is <span style="color:#8EC3FF;">still waiting.</span></td></tr>
      <tr><td style="padding:28px 0 0;"><img src="${base}/eoy-hero.jpg?v=2" width="600" alt="A glowing ConsentBit privacy shield inside a snow globe" style="width:100%;max-width:600px;height:auto;"></td></tr>
      <tr><td style="padding:0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#141B45" style="background-color:#141B45;border-top:1px solid #2A3566;"><tr>
          <td class="ticket-cell first" width="50%" valign="top" style="padding:24px 22px 24px 40px;">
            <div style="font-family:${FS};font-size:11px;font-weight:700;letter-spacing:2px;color:#9AA6CF;">MONTHLY PLANS</div>
            <div style="padding-top:8px;font-family:${HS};font-size:30px;line-height:36px;font-weight:600;color:#FFFFFF;">15% off</div>
          </td>
          <td class="ticket-cell" width="50%" valign="top" style="padding:24px 22px 24px 40px;border-left:1px solid #2A3566;">
            <div style="font-family:${FS};font-size:11px;font-weight:700;letter-spacing:2px;color:#9AA6CF;">YEARLY PLANS</div>
            <div style="padding-top:8px;font-family:${HS};font-size:30px;line-height:36px;font-weight:600;color:#FFFFFF;">25% off</div>
          </td>
        </tr></table>
      </td></tr>
    </table>
  </td></tr>
  <tr><td bgcolor="#FFFFFF" style="background-color:#FFFFFF;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td class="px" style="padding:44px 56px 0;font-family:${FS};font-size:17px;line-height:28px;color:#2B2F45;">
        ${bp(hello)}
        ${bp(intro[0])}
        ${bp(intro[1])}
        <p style="margin:0 0 12px;"><strong style="color:#0E0A25;">Here's a quick reminder:</strong></p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F0F5FF;border:1px dashed #9BB5ED;border-radius:8px;margin-bottom:12px;"><tr><td align="center" style="padding:22px;">${codeBox}</td></tr></table>
        <p style="margin:0 0 18px;font-size:14px;line-height:22px;color:#555555;">Your discount: <strong>${esc(discount)}</strong><br>Your offer: <strong>Available for all ConsentBit plans.</strong></p>
        ${bp(outro[0])}
        ${bp(outro[1])}
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;"><tr><td bgcolor="#0777E6" style="background-color:#0777E6;border-radius:8px;"><a href="${esc(link)}" style="display:inline-block;padding:14px 28px;font-family:${FS};font-size:16px;font-weight:700;color:#FFFFFF;">Complete Your Purchase</a></td></tr></table>
        ${bp(close, true)}
      </td></tr>
      <tr><td class="px" style="padding:24px 56px 0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="border-top:1px solid #E2E7F1;padding-top:20px;font-family:${FS};font-size:17px;line-height:28px;color:#2B2F45;">
          Best,<br><strong style="color:#0E0A25;">Team ConsentBit</strong><br>
          <span style="font-family:${HS};font-weight:600;color:#0777E6;">Consent, Done Better.</span>
        </td></tr></table>
      </td></tr>
      <tr><td style="padding:0 0 44px;font-size:0;line-height:0;">&nbsp;</td></tr>
    </table>
  </td></tr>
  <tr><td bgcolor="#0A0F2C" style="background-color:#0A0F2C;border-radius:0 0 20px 20px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td class="px" align="center" style="padding:30px 40px 8px;"><img src="${base}/consentbit-logo-light.png?v=2" width="128" height="16" alt="ConsentBit" style="width:128px;height:16px;"></td></tr>
      <tr><td class="px" align="center" style="padding:8px 40px 30px;font-family:${FS};font-size:12px;line-height:19px;color:#8F9AC2;">Consent, Done Better.<br>You're receiving this email because you requested a ConsentBit coupon code.${unsubscribeUrl ? '<br><a href="' + esc(unsubscribeUrl) + '" style="color:#8F9AC2;text-decoration:underline;">Unsubscribe</a>' : ''}</td></tr>
    </table>
  </td></tr>
</table></td></tr></table></body></html>`;

  const text = [
    hello,
    ...intro,
    codeLines.map((c) => `${c.label}: ${c.code}`).concat(details.map(([k, v]) => `${k}: ${v}`)).join('\n'),
    ...outro,
    `Complete Your Purchase: ${link}`,
    close,
    'Best,\nTeam ConsentBit\nConsent, Done Better.',
  ]
    .concat(unsubscribeUrl ? [`Unsubscribe: ${unsubscribeUrl}`] : [])
    .join('\n\n');

  return { subject, html, text };
}

/** Same sender as the code email; falls back to the default sender if Brevo rejects it. */
async function sendReminder(env, { email, name, firstName, codes, unsubscribeUrl }) {
  const { subject, html, text } = buildReminderEmail(env, { firstName, codes, unsubscribeUrl });
  const from = {
    email: String(env.EOY26_FROM_EMAIL || '').trim() || 'web@marketing.consentbit.com',
    name: String(env.EOY26_FROM_NAME || '').trim() || 'ConsentBit',
  };
  let ok = false;
  try {
    ok = (await sendBrevoEmail(env, { to: email, name, subject, html, text, from })) === true;
  } catch (e) {
    console.warn('[Eoy26Reminder] marketing sender threw', e?.message);
  }
  if (!ok) ok = (await sendBrevoEmail(env, { to: email, name, subject, html, text })) === true;
  return ok;
}

/**
 * People whose last contact (the previous reminder, else the code email) is REMIND_EVERY_DAYS or
 * more old and who have used no code. Skipped (unsubscribed / muted) rows are never due again.
 * Returns one entry per code row: { email, plan, name, prev, codes: [{ billing, code }] }.
 */
async function dueLeads(db, now, limit) {
  const { results = [] } = await db
    .prepare(
      `SELECT e.email, e.plan, e.name, e.code, e.reminderSentAt AS prev FROM Eoy26Code e
        WHERE e.code IS NOT NULL
          AND e.emailSentAt IS NOT NULL
          AND substr(e.emailSentAt, 1, 10) >= ?1
          AND (e.reminderSentAt IS NULL OR e.reminderSentAt NOT LIKE 'skipped:%')
          AND substr(COALESCE(e.reminderSentAt, e.emailSentAt), 1, 10) <= ?2
          AND NOT EXISTS (SELECT 1 FROM Eoy26Code r WHERE r.email = e.email AND r.redeemedAt IS NOT NULL)
        ORDER BY COALESCE(e.reminderSentAt, e.emailSentAt) ASC
        LIMIT ${Number(limit)}`,
    )
    .bind(daysAgo(now, DUE_MAX_DAYS), daysAgo(now, REMIND_EVERY_DAYS))
    .all();

  // One entry per code row (separate monthly / yearly emails), at most `limit` per tick.
  return results
    .filter((r) => norm(r.email))
    .slice(0, limit)
    .map((r) => ({ email: norm(r.email), plan: r.plan, name: r.name || '', prev: r.prev ?? null, codes: [{ billing: r.plan, code: r.code }] }));
}

/**
 * Called on every cron tick. Works from RUN_HOUR_UTC, a slice of leads per tick, until none are
 * due; then it is done for the day. A dry-run lists everything in one pass.
 */
export async function runEoy26Reminders(env, ctx, { now = new Date() } = {}) {
  const mode = reminderMode(env);
  if (mode === 'off') return { skipped: 'off' };
  if (now.getTime() > SALE_ENDS_AT) return { skipped: 'sale-ended' };
  if (now.getUTCHours() < RUN_HOUR_UTC) return { skipped: 'before-hour' };
  const db = env?.CONSENT_WEBAPP;
  if (!db) return { skipped: 'no-db' };

  await ensureMarketingTables(db);
  const today = now.toISOString().slice(0, 10);
  // MarketingSequenceState ids 1 / 2 belong to the marketing sequence; 3 = reminder on, 4 = dry-run.
  const stateId = mode === 'on' ? 3 : 4;
  const state = await db
    .prepare('SELECT runDate, done FROM MarketingSequenceState WHERE id = ?1')
    .bind(stateId)
    .first()
    .catch(() => null);
  if (state && state.runDate === today && Number(state.done) === 1) return { skipped: 'done-today' };

  const dry = mode === 'dry-run';
  let leads;
  try {
    leads = await dueLeads(db, now, dry ? DRY_RUN_LIMIT : PER_TICK);
  } catch (e) {
    // Most likely the reminderSentAt column has not been added yet.
    console.warn('[Eoy26Reminder] lookup failed (is reminderSentAt added?)', e?.message);
    return { skipped: 'lookup-failed' };
  }

  let sent = 0;
  for (const lead of leads) {
    const skip = isEmailMuted(lead.email) ? 'muted' : null;
    try {
      if (dry) {
        // Read-only: marketingPrefFor() would create a preference row, so the unsubscribe
        // check is left out of the dry-run list.
        console.log('[Eoy26Reminder] dry-run', { to: lead.email, plan: lead.plan, result: skip ? `skip:${skip}` : 'send' });
        continue;
      }
      const pref = skip ? null : await marketingPrefFor(env, db, lead.email);
      const why = skip || (pref.unsubscribed ? 'unsubscribed' : null);

      const stamp = now.toISOString();
      // Claim BEFORE sending so overlapping cron ticks cannot send twice (the update only matches
      // if reminderSentAt is still what we read). A skipped lead is claimed too (so it is not looked
      // at every minute), but the admin column then reads "Skipped" via the prefix below.
      const claimed = await db
        .prepare('UPDATE Eoy26Code SET reminderSentAt = ?1 WHERE email = ?2 AND plan = ?3 AND reminderSentAt IS ?4')
        .bind(why ? `skipped:${why}` : stamp, lead.email, lead.plan, lead.prev)
        .run();
      if (!(claimed?.meta?.changes > 0) || why) continue;

      const ok = await sendReminder(env, {
        email: lead.email,
        name: lead.name,
        // "amy lee" -> "Amy" (same capitalisation as the code email in handlers/eoy26Code.js)
        firstName: firstNameOf(lead.name).replace(/^\p{L}/u, (c) => c.toUpperCase()) || undefined,
        codes: lead.codes,
        unsubscribeUrl: pref.unsubscribeUrl,
      });
      if (ok) {
        sent++;
      } else {
        // Un-claim (back to the previous value) so a later tick retries; stop this tick so a Brevo outage is not hammered.
        await db.prepare('UPDATE Eoy26Code SET reminderSentAt = ?4 WHERE email = ?1 AND plan = ?3 AND reminderSentAt = ?2').bind(lead.email, stamp, lead.plan, lead.prev).run();
        console.warn('[Eoy26Reminder] send failed, will retry', lead.email);
        break;
      }
    } catch (err) {
      console.warn('[Eoy26Reminder] lead failed:', err?.message || err);
    }
  }

  const done = dry || leads.length === 0 ? 1 : 0;
  await db
    .prepare(
      `INSERT INTO MarketingSequenceState (id, runDate, done, updatedAt) VALUES (?4, ?1, ?2, ?3)
       ON CONFLICT(id) DO UPDATE SET runDate = ?1, done = ?2, updatedAt = ?3`,
    )
    .bind(today, done, now.toISOString(), stateId)
    .run();

  if (leads.length) console.log('[Eoy26Reminder]', mode, JSON.stringify({ seen: leads.length, sent }));
  return { mode, done: !!done, seen: leads.length, sent };
}
