// src/services/marketingSequence.js — the marketing email sequence (docs/marketing email.txt).
//
// Decides WHO gets WHICH email on WHICH day. The wording of every email is in
// services/email.js.
//
//   Sequence 1  every account          day 45  sendMarketingDay45Email
//   Trial       14-day free trial      day 13  sendTrialEndingEmail (the day before
//                                      it ends; counted from the trial, not signup)
//   Sequence 2  Free plan              day 60  sendFreeUserDay60Email
//   Sequence 3  Basic plan             day 60  sendBasicUserDay60Email
//   Sequence 4  Essential plan         day 60  sendEssentialUserDay60Email
//               (Growth gets no day-60 email: there is nothing to upgrade to.)
//   Sequence 5  script removed         first email: lifecycleEmails.notifyScriptRemoved,
//                                      sent by the plan-ended sweep when it finds the
//                                      script gone (not from this file)
//                                      day 20-30 after that: sendWinbackEmail (this file)
//
// Days are counted from User.createdAt (the signup date).
//
// Flag MARKETING_SEQUENCE: "off" (default, no-op), "dry-run" (logs who would be
// emailed, sends nothing, writes no claims) or "on". Test and production share one
// D1, so turn it on in ONE worker only, like RETENTION_REMINDERS.
//
// No backfill: each step has a short window after its day. An account that is
// already past a window when the flag is turned on never gets that email, so
// switching this on does not mail the whole customer base.
//
// Every recipient is claimed in MarketingEmailSent (INSERT OR IGNORE) before the
// email goes out, so overlapping cron ticks cannot send twice. Accounts that are
// looked at and skipped are claimed too, with the reason in `status`.

import {
  isEmailMuted,
  sendMarketingDay45Email,
  sendFreeUserDay60Email,
  sendBasicUserDay60Email,
  sendEssentialUserDay60Email,
  sendWinbackEmail,
  sendTrialEndingEmail,
} from './email.js';
import { notifyScriptRemoved } from './lifecycleEmails.js';
import { getOrgOwnerEmail, inferTierPlanIdFromStripePriceId } from './db.js';

/** The daily pass starts at this hour (UTC). */
const RUN_HOUR_UTC = 10;
/** Recipients handled per step per cron tick. The cron runs every minute. */
const PER_TICK = 15;
/** Rows listed per step in a dry-run. */
const DRY_RUN_LIMIT = 200;

/**
 * Signup-age windows, in whole days. `maxDays` is the last day the email may
 * still go out if the cron missed the first day.
 */
const USER_STEPS = [
  { kind: 'day45', minDays: 45, maxDays: 51 },
  { kind: 'day60', minDays: 60, maxDays: 66 },
];

/** Claim kind for the trial-ends-tomorrow email. */
const TRIAL_KIND = 'trial13';

/** Sequence 5 second email: days since the script-removed email went out. */
const WINBACK = { kind: 'winback', minDays: 20, maxDays: 30 };

/** Sequence 5 first email: how fresh a removal must be, and the no-consent quiet period. */
const REMOVED = { maxDays: 10, quietDays: 3 };
const STAGING_SUFFIXES = ['.webflow.io', '.framer.website', '.framer.app', '.pages.dev', '.vercel.app', 'localhost'];

const PLAN_RANK = { free: 0, basic: 1, essential: 2, growth: 3 };

const norm = (e) => String(e || '').trim().toLowerCase();

function ymd(d) {
  return d.toISOString().slice(0, 10);
}

function daysAgo(now, n) {
  return ymd(new Date(now.getTime() - n * 24 * 60 * 60 * 1000));
}

/** "Jane Doe" → "Jane". Empty when the stored name is missing or is an email address. */
export function firstNameOf(name) {
  const n = String(name || '').trim();
  if (!n || n.includes('@')) return '';
  return n.split(/\s+/)[0];
}

export function sequenceMode(env) {
  const v = String(env?.MARKETING_SEQUENCE || 'off').trim().toLowerCase();
  return v === 'on' || v === 'dry-run' ? v : 'off';
}

// ─── Tables ──────────────────────────────────────────────────────────────────

let tablesReady = null;

export async function ensureMarketingTables(db) {
  if (!tablesReady) {
    tablesReady = db
      .batch([
        // subjectId is a User id for day45/day60, a Site id for winback
        // and a Subscription id for trial13.
        db.prepare(
          `CREATE TABLE IF NOT EXISTS MarketingEmailSent (
             subjectId TEXT NOT NULL, kind TEXT NOT NULL, status TEXT,
             recipientEmail TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
             PRIMARY KEY (subjectId, kind))`,
        ),
        // One row per address that has been sent a marketing email: its unsubscribe
        // token, and when it unsubscribed (NULL = still subscribed).
        db.prepare(
          `CREATE TABLE IF NOT EXISTS MarketingEmailPref (
             email TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE,
             unsubscribedAt TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)`,
        ),
        db.prepare(
          `CREATE TABLE IF NOT EXISTS MarketingSequenceState (
             id INTEGER PRIMARY KEY, runDate TEXT, done INTEGER DEFAULT 0, updatedAt TEXT)`,
        ),
      ])
      .catch((e) => {
        tablesReady = null;
        throw e;
      });
  }
  return tablesReady;
}

// ─── Unsubscribe ─────────────────────────────────────────────────────────────

function unsubscribeBase(env) {
  return String(env?.API_BASE_URL || 'https://manager.consentbit.com').replace(/\/$/, '');
}

/**
 * The address's unsubscribe link, plus whether it has already unsubscribed.
 * Creates the token row the first time an address is seen.
 * @returns {Promise<{ unsubscribed: boolean, unsubscribeUrl: string }>}
 */
export async function marketingPrefFor(env, db, email) {
  const addr = norm(email);
  await ensureMarketingTables(db);
  await db
    .prepare('INSERT OR IGNORE INTO MarketingEmailPref (email, token) VALUES (?1, ?2)')
    .bind(addr, crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, ''))
    .run();
  const row = await db
    .prepare('SELECT token, unsubscribedAt FROM MarketingEmailPref WHERE email = ?1')
    .bind(addr)
    .first();
  const unsubscribedAt = row?.unsubscribedAt ?? row?.unsubscribedat ?? null;
  return {
    unsubscribed: !!unsubscribedAt,
    unsubscribeUrl: `${unsubscribeBase(env)}/email/unsubscribe?t=${encodeURIComponent(row?.token || '')}`,
  };
}

/** Read-only version for dry-runs: never creates a row. */
async function isUnsubscribed(db, email) {
  const row = await db
    .prepare('SELECT unsubscribedAt FROM MarketingEmailPref WHERE email = ?1')
    .bind(norm(email))
    .first()
    .catch(() => null);
  return !!(row?.unsubscribedAt ?? row?.unsubscribedat);
}

/** The address behind a token, or null. */
export async function findPrefByToken(db, token) {
  const t = String(token || '').trim();
  if (!/^[a-f0-9]{32,80}$/i.test(t)) return null;
  await ensureMarketingTables(db);
  return db
    .prepare('SELECT email, unsubscribedAt FROM MarketingEmailPref WHERE token = ?1')
    .bind(t)
    .first();
}

export async function unsubscribeByToken(db, token) {
  const pref = await findPrefByToken(db, token);
  if (!pref) return null;
  await db
    .prepare('UPDATE MarketingEmailPref SET unsubscribedAt = COALESCE(unsubscribedAt, ?1) WHERE email = ?2')
    .bind(new Date().toISOString(), pref.email)
    .run();
  return pref.email;
}

// ─── Who is the account, and what plan is it on ──────────────────────────────

/**
 * Sites and highest live plan across the organizations this user owns.
 * A cancelled or ended subscription does not count: that account is on Free.
 */
export async function accountSnapshot(db, env, userId) {
  const { results: orgs = [] } = await db
    .prepare('SELECT id FROM Organization WHERE ownerUserId = ?1')
    .bind(userId)
    .all();
  const orgIds = orgs.map((o) => o.id).filter(Boolean);
  if (!orgIds.length) return { siteCount: 0, planId: 'free' };

  const marks = orgIds.map((_, i) => `?${i + 1}`).join(',');
  const siteRow = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM Site WHERE organizationId IN (${marks})`)
    .bind(...orgIds)
    .first();
  const { results: subs = [] } = await db
    .prepare(
      `SELECT planId, stripePriceId FROM Subscription
        WHERE organizationId IN (${marks})
          AND LOWER(COALESCE(status, '')) IN ('active', 'trialing')
          AND endedAt IS NULL`,
    )
    .bind(...orgIds)
    .all();

  let planId = 'free';
  for (const s of subs) {
    let p = String(s.planId ?? s.planid ?? '').toLowerCase();
    if (!(p in PLAN_RANK) || p === 'free') {
      p = inferTierPlanIdFromStripePriceId(env, s.stripePriceId ?? s.stripepriceid ?? null) || 'free';
    }
    if (PLAN_RANK[p] > PLAN_RANK[planId]) planId = p;
  }
  return { siteCount: Number(siteRow?.cnt ?? 0), planId };
}

/**
 * Pure: which email a user gets for a step, or why they get none.
 * @returns {{ send: Function } | { skip: string }}
 */
export function pickUserEmail(kind, { siteCount, planId }) {
  // Day 45 and day 60 talk about the banner the customer is running.
  if (!siteCount) return { skip: 'no-site' };
  if (kind === 'day45') return { send: sendMarketingDay45Email };
  if (planId === 'growth') return { skip: 'growth' };
  if (planId === 'essential') return { send: sendEssentialUserDay60Email };
  if (planId === 'basic') return { send: sendBasicUserDay60Email };
  return { send: sendFreeUserDay60Email };
}

// ─── Claims ──────────────────────────────────────────────────────────────────

async function claim(db, subjectId, kind, status, email) {
  const r = await db
    .prepare(
      `INSERT OR IGNORE INTO MarketingEmailSent (subjectId, kind, status, recipientEmail)
       VALUES (?1, ?2, ?3, ?4)`,
    )
    .bind(subjectId, kind, status, email || null)
    .run();
  return (r?.meta?.changes || 0) > 0;
}

// ─── Steps ───────────────────────────────────────────────────────────────────

/** Users whose signup date is inside the step's window and who have no claim yet. */
async function dueUsers(db, step, now, limit) {
  // substr() because createdAt holds "2026-01-02 03:04:05" on some rows and an ISO
  // string on others; the first 10 characters are the date in both.
  const { results = [] } = await db
    .prepare(
      `SELECT u.id, u.email, u.name FROM User u
        WHERE substr(u.createdAt, 1, 10) BETWEEN ?1 AND ?2
          AND NOT EXISTS (SELECT 1 FROM MarketingEmailSent m WHERE m.subjectId = u.id AND m.kind = ?3)
        ORDER BY u.createdAt ASC LIMIT ${Number(limit)}`,
    )
    .bind(daysAgo(now, step.maxDays), daysAgo(now, step.minDays), step.kind)
    .all();
  return results;
}

async function runUserStep(env, db, step, mode, now) {
  const dry = mode === 'dry-run';
  const users = await dueUsers(db, step, now, dry ? DRY_RUN_LIMIT : PER_TICK);
  let sent = 0;

  for (const u of users) {
    const email = norm(u.email);
    try {
      let decision;
      if (!email) decision = { skip: 'no-email' };
      else if (isEmailMuted(email)) decision = { skip: 'muted' };
      else decision = pickUserEmail(step.kind, await accountSnapshot(db, env, u.id));

      if (dry) {
        const unsub = !decision.skip && (await isUnsubscribed(db, email));
        console.log('[MarketingSequence] dry-run', {
          kind: step.kind,
          to: email || null,
          result: decision.skip ? `skip:${decision.skip}` : unsub ? 'skip:unsubscribed' : decision.send.name,
        });
        continue;
      }

      if (decision.skip) {
        await claim(db, u.id, step.kind, `skipped:${decision.skip}`, email);
        continue;
      }
      const pref = await marketingPrefFor(env, db, email);
      if (pref.unsubscribed) {
        await claim(db, u.id, step.kind, 'skipped:unsubscribed', email);
        continue;
      }
      if (!(await claim(db, u.id, step.kind, 'sent', email))) continue;
      await decision
        .send(env, null, { to: email, name: firstNameOf(u.name) || undefined, unsubscribeUrl: pref.unsubscribeUrl })
        .catch(() => {});
      sent++;
    } catch (err) {
      console.warn(`[MarketingSequence] ${step.kind} user ${u.id} failed:`, err?.message || err);
    }
  }
  return { seen: users.length, sent };
}

/**
 * Sequence 5, second email. Sites that got the script-removed email 20-30 days
 * ago, still have no script and no live subscription.
 */
async function runWinback(env, db, mode, now) {
  const dry = mode === 'dry-run';
  const { results: sites = [] } = await db
    .prepare(
      `SELECT s.id, s.domain, s.customDomain, s.organizationId FROM Site s
        WHERE s.scriptRemovedEmailAt IS NOT NULL
          AND substr(s.scriptRemovedEmailAt, 1, 10) BETWEEN ?1 AND ?2
          AND COALESCE(s.scriptStatus, '') = 'removed'
          AND NOT EXISTS (SELECT 1 FROM MarketingEmailSent m WHERE m.subjectId = s.id AND m.kind = ?3)
          AND NOT EXISTS (
                SELECT 1 FROM Subscription live
                 WHERE (live.siteId = s.id OR (live.siteId IS NULL AND live.organizationId = s.organizationId))
                   AND LOWER(COALESCE(live.status, '')) IN ('active', 'trialing'))
        ORDER BY s.scriptRemovedEmailAt ASC LIMIT ${dry ? DRY_RUN_LIMIT : PER_TICK}`,
    )
    .bind(daysAgo(now, WINBACK.maxDays), daysAgo(now, WINBACK.minDays), WINBACK.kind)
    .all();

  let sent = 0;
  for (const site of sites) {
    try {
      const owner = await getOrgOwnerEmail(db, site.organizationId ?? site.organizationid ?? null);
      const email = norm(owner?.email);
      const skip = !email ? 'no-email' : isEmailMuted(email) ? 'muted' : null;

      if (dry) {
        const unsub = !skip && (await isUnsubscribed(db, email));
        console.log('[MarketingSequence] dry-run', {
          kind: WINBACK.kind,
          site: site.domain || site.id,
          to: email || null,
          result: skip ? `skip:${skip}` : unsub ? 'skip:unsubscribed' : 'sendWinbackEmail',
        });
        continue;
      }

      if (skip) {
        await claim(db, site.id, WINBACK.kind, `skipped:${skip}`, email);
        continue;
      }
      const pref = await marketingPrefFor(env, db, email);
      if (pref.unsubscribed) {
        await claim(db, site.id, WINBACK.kind, 'skipped:unsubscribed', email);
        continue;
      }
      if (!(await claim(db, site.id, WINBACK.kind, 'sent', email))) continue;
      await sendWinbackEmail(env, null, {
        to: email,
        name: firstNameOf(owner?.name) || undefined,
        unsubscribeUrl: pref.unsubscribeUrl,
      }).catch(() => {});
      sent++;
    } catch (err) {
      console.warn(`[MarketingSequence] winback site ${site.id} failed:`, err?.message || err);
    }
  }
  return { seen: sites.length, sent };
}

/**
 * Sequence 5, first email, for removals found by the 10-day live-site check
 * (Admin-Dashboard-Server banner sweep). Plans that ENDED are emailed straight away by
 * subscriptionEndSweep.js; both share the claim Site.scriptRemovedEmailAt.
 *
 * A page without the script is not proof (GTM installs are not in the HTML), so a site
 * is emailed only if it was verified before, the page itself loaded, no visitor consent
 * arrived in the last few days, and it is not a staging address.
 */
async function runRemoved(env, db, mode, now) {
  const dry = mode === 'dry-run';
  const staging = STAGING_SUFFIXES.map(
    (x) => `AND LOWER(COALESCE(NULLIF(s.customDomain, ''), s.domain, '')) NOT LIKE '%${x}%'`,
  ).join(' ');
  const { results: sites = [] } = await db
    .prepare(
      `SELECT s.id, s.domain, s.customDomain, s.organizationId FROM Site s
        WHERE s.scriptStatus = 'removed'
          AND s.scriptRemovedEmailAt IS NULL
          AND substr(s.scriptRemovedAt, 1, 10) BETWEEN ?1 AND ?2
          AND COALESCE(s.scriptCheckFailures, 0) = 0
          AND COALESCE(s.verified, 0) = 1
          AND COALESCE(s.bannerStatusOverride, '') = ''
          ${staging}
          AND NOT EXISTS (SELECT 1 FROM Consent c WHERE c.siteId = s.id AND substr(c.createdAt, 1, 10) >= ?3)
        ORDER BY s.scriptRemovedAt ASC LIMIT ${dry ? DRY_RUN_LIMIT : PER_TICK}`,
    )
    .bind(daysAgo(now, REMOVED.maxDays), daysAgo(now, 0), daysAgo(now, REMOVED.quietDays))
    .all();

  let sent = 0;
  for (const site of sites) {
    if (dry) {
      console.log('[MarketingSequence] dry-run', { kind: 'removed', site: site.customDomain || site.domain || site.id });
      continue;
    }
    sent += await notifyScriptRemoved(env, db, site);
  }
  return { seen: sites.length, sent };
}

/**
 * Day 13 of the free trial: trials ending tomorrow (UTC date). One email per
 * trialing subscription. A day the cron misses is not made up.
 */
async function runTrialEnding(env, db, mode, now) {
  const dry = mode === 'dry-run';
  // The end date is the first 10 characters of the stored ISO string. The 15-day limit skips
  // rows left as 'trialing' whose period is no longer the trial (e.g. a yearly renewal).
  const { results: subs = [] } = await db
    .prepare(
      `SELECT sub.id, sub.organizationId, sub.planId, sub.stripePriceId FROM Subscription sub
        WHERE LOWER(COALESCE(sub.status, '')) = 'trialing'
          AND sub.endedAt IS NULL
          AND substr(sub.currentPeriodEnd, 1, 10) = date(?1, '+1 day')
          AND julianday(sub.currentPeriodEnd) - julianday(sub.currentPeriodStart) <= 15
          AND NOT EXISTS (SELECT 1 FROM MarketingEmailSent m WHERE m.subjectId = sub.id AND m.kind = ?2)
        ORDER BY sub.currentPeriodEnd ASC LIMIT ${dry ? DRY_RUN_LIMIT : PER_TICK}`,
    )
    .bind(ymd(now), TRIAL_KIND)
    .all();

  let sent = 0;
  for (const sub of subs) {
    try {
      const owner = await getOrgOwnerEmail(db, sub.organizationId ?? sub.organizationid ?? null);
      const email = norm(owner?.email);
      let planId = String(sub.planId ?? sub.planid ?? '').toLowerCase();
      if (!(planId in PLAN_RANK) || planId === 'free') {
        planId = inferTierPlanIdFromStripePriceId(env, sub.stripePriceId ?? sub.stripepriceid ?? null) || '';
      }
      const skip = !email ? 'no-email' : isEmailMuted(email) ? 'muted' : !planId ? 'no-plan' : null;

      if (dry) {
        const unsub = !skip && (await isUnsubscribed(db, email));
        console.log('[MarketingSequence] dry-run', {
          kind: TRIAL_KIND,
          to: email || null,
          plan: planId || null,
          result: skip ? `skip:${skip}` : unsub ? 'skip:unsubscribed' : 'sendTrialEndingEmail',
        });
        continue;
      }

      if (skip) {
        await claim(db, sub.id, TRIAL_KIND, `skipped:${skip}`, email);
        continue;
      }
      const pref = await marketingPrefFor(env, db, email);
      if (pref.unsubscribed) {
        await claim(db, sub.id, TRIAL_KIND, 'skipped:unsubscribed', email);
        continue;
      }
      if (!(await claim(db, sub.id, TRIAL_KIND, 'sent', email))) continue;
      await sendTrialEndingEmail(env, null, {
        to: email,
        name: firstNameOf(owner?.name) || undefined,
        planName: `${planId.charAt(0).toUpperCase()}${planId.slice(1)} plan`,
        unsubscribeUrl: pref.unsubscribeUrl,
      }).catch(() => {});
      sent++;
    } catch (err) {
      console.warn(`[MarketingSequence] trial13 subscription ${sub.id} failed:`, err?.message || err);
    }
  }
  return { seen: subs.length, sent };
}

// ─── Cron entry point ────────────────────────────────────────────────────────

/**
 * Called on every cron tick. Works from RUN_HOUR_UTC, a slice of recipients per
 * tick, until every step comes back empty; then it is done for the day.
 * A dry-run lists everything in one pass and is done.
 */
export async function runMarketingSequence(env, ctx, { now = new Date() } = {}) {
  const mode = sequenceMode(env);
  if (mode === 'off') return { skipped: 'off' };
  if (now.getUTCHours() < RUN_HOUR_UTC) return { skipped: 'before-hour' };
  const db = env?.CONSENT_WEBAPP;
  if (!db) return { skipped: 'no-db' };

  await ensureMarketingTables(db);
  const today = ymd(now);
  // One state row per mode. Test and production share this database: a dry-run on
  // one worker must not mark the day done for the worker that is sending.
  const stateId = mode === 'on' ? 1 : 2;
  const state = await db
    .prepare('SELECT runDate, done FROM MarketingSequenceState WHERE id = ?1')
    .bind(stateId)
    .first()
    .catch(() => null);
  if (state && state.runDate === today && Number(state.done) === 1) return { skipped: 'done-today' };

  const out = {};
  let seen = 0;
  for (const step of USER_STEPS) {
    out[step.kind] = await runUserStep(env, db, step, mode, now);
    seen += out[step.kind].seen;
  }
  out.trial13 = await runTrialEnding(env, db, mode, now).catch((err) => {
    console.warn('[MarketingSequence] trial13 failed:', err?.message || err);
    return { seen: 0, sent: 0 };
  });
  seen += out.trial13.seen;
  out.winback = await runWinback(env, db, mode, now).catch((err) => {
    console.warn('[MarketingSequence] winback failed:', err?.message || err);
    return { seen: 0, sent: 0 };
  });
  seen += out.winback.seen;
  out.removed = await runRemoved(env, db, mode, now).catch((err) => {
    console.warn('[MarketingSequence] removed failed:', err?.message || err);
    return { seen: 0, sent: 0 };
  });
  seen += out.removed.seen;

  const done = mode === 'dry-run' || seen === 0 ? 1 : 0;
  await db
    .prepare(
      `INSERT INTO MarketingSequenceState (id, runDate, done, updatedAt) VALUES (?4, ?1, ?2, ?3)
       ON CONFLICT(id) DO UPDATE SET runDate = ?1, done = ?2, updatedAt = ?3`,
    )
    .bind(today, done, now.toISOString(), stateId)
    .run();

  if (seen) console.log('[MarketingSequence]', mode, JSON.stringify(out));
  return { mode, done: !!done, ...out };
}
