// One-time backfill for EOY codes used before the webhook started recording them.
// Reads Stripe only and writes a .sql file of UPDATEs; it does not touch the database.
//
//   PowerShell:  $env:STRIPE_SECRET_KEY = '<live key, read access is enough>'
//                node scripts/eoy26-redemption-backfill.mjs
//   then:        npx wrangler d1 execute <CONSENT_WEBAPP db name> --remote --file eoy26-redemption-backfill.sql

import { writeFileSync } from 'node:fs';

const key = process.env.STRIPE_SECRET_KEY;
if (!key) {
  console.error('Set STRIPE_SECRET_KEY first.');
  process.exit(1);
}

// Same as promoUses() in src/services/eoy26Redemption.js (plain Node cannot import that file).
function promoUses(object) {
  const list = [object?.discount, ...(Array.isArray(object?.discounts) ? object.discounts : [])];
  return list.flatMap((d) => {
    const promo = d && typeof d === 'object' ? d.promotion_code : null;
    const promoId = typeof promo === 'string' ? promo : promo?.id;
    return promoId ? [{ promoId, start: d.start || null }] : [];
  });
}

async function get(path) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, { headers: { Authorization: `Bearer ${key}` } });
  const data = await res.json();
  if (data.error) throw new Error(`${path}: ${data.error.message}`);
  return data;
}

async function* listAll(path) {
  let after = '';
  for (;;) {
    const page = await get(`${path}&limit=100${after ? `&starting_after=${after}` : ''}`);
    yield* page.data;
    if (!page.has_more) return;
    after = page.data[page.data.length - 1].id;
  }
}

const since = Math.floor(Date.parse('2026-12-01T00:00:00Z') / 1000);

const used = new Map(); // promo id -> code
for await (const p of listAll(`promotion_codes?created[gte]=0`)) {
  if (String(p.code).toUpperCase().startsWith('EOY-') && p.times_redeemed > 0) used.set(p.id, p.code);
}
console.log(`EOY codes Stripe counts as used: ${used.size}`);

const found = new Map(); // promo id -> { subId, start }
const statuses = new Map(); // subscription id -> status
const note = (subId, object) => {
  for (const u of promoUses(object)) {
    if (used.has(u.promoId) && !found.has(u.promoId)) found.set(u.promoId, { subId, start: u.start });
  }
};

for await (const s of listAll('subscriptions?status=all&expand[]=data.discounts')) {
  statuses.set(s.id, s.status);
  if (!String(s.status).startsWith('incomplete')) note(s.id, s);
}
for await (const inv of listAll(`invoices?created[gte]=${since}&expand[]=data.discounts`)) {
  const ref = inv.subscription || inv.parent?.subscription_details?.subscription;
  const subId = typeof ref === 'string' ? ref : ref?.id;
  if (subId && !String(statuses.get(subId)).startsWith('incomplete')) note(subId, inv);
}

const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
const lines = [...found].map(([promoId, f]) => {
  const at = f.start ? new Date(f.start * 1000).toISOString() : new Date().toISOString();
  return `UPDATE Eoy26Code SET redeemedAt = ${q(at)}, redeemedSubscriptionId = ${q(f.subId)} WHERE stripePromoId = ${q(promoId)} AND redeemedAt IS NULL;`;
});
writeFileSync('eoy26-redemption-backfill.sql', lines.join('\n') + '\n');
console.log(`Wrote ${lines.length} UPDATE(s) to eoy26-redemption-backfill.sql`);

const unmatched = [...used].filter(([id]) => !found.has(id)).map(([, code]) => code);
if (unmatched.length) {
  console.log(`Used in Stripe but no live or past subscription found (e.g. payment never completed): ${unmatched.join(', ')}`);
}
