// src/handlers/pluginOffer.js
//
// GET /api/plugin-offer?platform=webflow|framer
//   → { success: true, offer: null | { id, headline, code, ctaLabel, linkUrl,
//        bgColor, textColor, image, imageAlt, effect, startsAt, endsAt } }
//
// The offer bar shown in the Webflow app and the Framer plugin. Offers are created
// in the admin dashboard (Admin-Dashboard-Server handlers/adminDashboard/pluginOffers.js,
// same PluginOffer table), so changing or ending an offer needs no plugin release.
//
// Public and unauthenticated on purpose: the request carries no site, project or
// account data — only the platform name — and the answer is marketing content.
// Only an offer that is switched on and inside its start/end window is returned;
// the plugin also hides the bar by itself at endsAt.

// Keep in step with TABLE_SQL in Admin-Dashboard-Server/.../pluginOffers.js.
const TABLE_SQL = `CREATE TABLE IF NOT EXISTS PluginOffer (
  id        TEXT PRIMARY KEY,
  name      TEXT,
  platforms TEXT NOT NULL,
  headline  TEXT,
  code      TEXT,
  ctaLabel  TEXT,
  linkUrl   TEXT,
  bgColor   TEXT,
  textColor TEXT,
  imageData TEXT,
  imageAlt  TEXT,
  startsAt  TEXT NOT NULL,
  endsAt    TEXT NOT NULL,
  enabled   INTEGER NOT NULL DEFAULT 1,
  createdBy TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  effect    TEXT
)`;

const PLATFORMS = ['webflow', 'framer'];

let tableReady = false;
async function ensureTable(db) {
  if (tableReady) return;
  await db.prepare(TABLE_SQL).run();
  // A table created before `effect` existed: add the column. Fails harmlessly once it is there.
  try {
    await db.prepare('ALTER TABLE PluginOffer ADD COLUMN effect TEXT').run();
  } catch (_) {}
  tableReady = true;
}

function json(body, status = 200) {
  return Response.json(body, {
    status,
    // Short browser cache: reopening the plugin does not refetch every time, and an
    // edit in the admin dashboard still shows within a few minutes.
    headers: { 'Cache-Control': 'public, max-age=300' },
  });
}

export async function handlePluginOffer(request, env) {
  if (request.method !== 'GET') {
    return Response.json({ success: false, error: 'Method not allowed' }, { status: 405 });
  }
  const platform = String(new URL(request.url).searchParams.get('platform') || '').trim().toLowerCase();
  if (!PLATFORMS.includes(platform)) {
    return Response.json({ success: false, error: 'platform must be webflow or framer' }, { status: 400 });
  }
  const db = env.CONSENT_WEBAPP;
  if (!db) return json({ success: true, offer: null });

  try {
    await ensureTable(db);
    const { results = [] } = await db
      .prepare(`SELECT * FROM PluginOffer WHERE enabled = 1 ORDER BY startsAt DESC LIMIT 50`)
      .all();

    const now = Date.now();
    const row = results.find((r) => {
      const on = String(r.platforms || '').split(',').map((p) => p.trim()).includes(platform);
      const start = Date.parse(r.startsAt);
      const end = Date.parse(r.endsAt);
      return on && Number.isFinite(start) && Number.isFinite(end) && start <= now && now < end;
    });
    if (!row) return json({ success: true, offer: null });

    return json({
      success: true,
      offer: {
        id: row.id,
        headline: row.headline || '',
        code: row.code || '',
        ctaLabel: row.ctaLabel || '',
        linkUrl: row.linkUrl || '',
        bgColor: row.bgColor || '',
        textColor: row.textColor || '',
        image: row.imageData || '',
        imageAlt: row.imageAlt || '',
        effect: row.effect || '',
        startsAt: row.startsAt,
        endsAt: row.endsAt,
      },
    });
  } catch (err) {
    // An offer is never worth an error in the plugin: no bar is the safe answer.
    console.warn('[plugin-offer] lookup failed', err?.message || err);
    return json({ success: true, offer: null });
  }
}
