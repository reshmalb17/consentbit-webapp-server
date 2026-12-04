// src/services/db.js
import { truncateIp } from '../utils/ipTruncate.js';

// --- Schema ---

// Cache per Worker instance — ensureSchema only runs once per cold start.
import { clearFreeFallbackForSite } from './freeFallback.js';

const _schemaEnsured = new WeakMap();

// ⚠️ BUMP THIS WHENEVER YOU ADD OR CHANGE DDL IN _runEnsureSchema() BELOW. ⚠️
// The stamped version is what lets a cold start skip all 108 DDL statements. If you
// add a CREATE/ALTER below and DO NOT bump this, the new statement will never run on
// any environment that is already stamped at the current version.
// HELD AT 1 ON PURPOSE — do not bump without deploying BOTH workers together.
//
// consent-webapp-manager and consent-webapp-manager-production are separate scripts that
// share ONE database, so they share this stamp. Bumping it and deploying only one made
// them disagree: each cold start read the other's number, re-ran all ~108 DDL statements
// (~17s) and re-stamped its own. That blew past serverFetch's 20s abort and surfaced as
// intermittent 500s and cancelled signups, while warm isolates worked fine.
//
// The v2 additions (User.emailVerifiedAt, EmailVerificationToken) are ALREADY APPLIED to
// consent-webapp-eu — verified directly — so holding at 1 loses nothing. A brand-new
// database is unaffected either way: with no SchemaVersion row at all the full migration
// still runs and creates everything below, including those two.
const SCHEMA_VERSION = 1;

/**
 * Idempotent schema setup, run once per Worker isolate.
 *
 * Caches the in-flight PROMISE rather than a boolean. The previous version set a
 * boolean *before* awaiting the work, which meant (a) a concurrent caller could sail
 * past a half-applied schema, and (b) if the migration threw, the flag stayed set so
 * the failure was never retried — the next request silently skipped the whole thing.
 * That is why a failed login "worked on retry" without anything being fixed.
 */
export async function ensureSchema(db) {
  const inflight = _schemaEnsured.get(db);
  if (inflight) return inflight;

  const p = _runEnsureSchema(db).catch((err) => {
    // Clear the cache so the next request genuinely retries instead of skipping.
    _schemaEnsured.delete(db);
    throw err;
  });
  _schemaEnsured.set(db, p);
  return p;
}

async function _runEnsureSchema(db) {
  const _schemaT0 = Date.now();

  // ── Fast path ────────────────────────────────────────────────────────────────
  // Every deployed environment already has these tables, so the 108 DDL statements
  // below are a no-op that measured 8–28s of D1 round-trips on every cold start and
  // blocked real requests behind it. One SELECT replaces them.
  // A missing table (brand-new DB, or first run after this change) throws here and
  // falls through to the full migration, which creates it.
  try {
    const stamped = await db.prepare('SELECT version FROM SchemaVersion WHERE id = 1').first();
    if (stamped && Number(stamped.version) === SCHEMA_VERSION) {
      return;
    }
  } catch (e) {
    // "no such table" = SchemaVersion does not exist yet — run the full migration below.
    // Anything else is a transient D1 error (timeout / dropped connection): check once
    // more before paying for 108 DDL statements against a database that is already struggling.
    if (!/no such table/i.test(String(e?.message || e))) {
      console.warn('[ensureSchema] version check failed, retrying once:', e?.message || e);
      try {
        const stamped = await db.prepare('SELECT version FROM SchemaVersion WHERE id = 1').first();
        if (stamped && Number(stamped.version) === SCHEMA_VERSION) {
          return;
        }
      } catch (_) {
        // Still failing — fall through to the full migration, as before.
      }
    }
  }

  // Diagnostic: this only ever logs on the FIRST request to a fresh isolate.
  // If you see COLD START but never the matching "completed" line, the migration
  // threw partway — that throw is what surfaces as a 500 to the caller.
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS Site (
      id TEXT PRIMARY KEY,
      organizationId TEXT,
      name TEXT NOT NULL,
      domain TEXT UNIQUE NOT NULL,
      cdnScriptId TEXT UNIQUE NOT NULL,
      apiKey TEXT UNIQUE NOT NULL,
      banner_type TEXT DEFAULT 'gdpr',
      region_mode TEXT DEFAULT 'gdpr',
      ga_measurement_id TEXT,
      verified INTEGER DEFAULT 0,
      verified_at DATETIME,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  // Add verified columns if they don't exist (for existing tables)
  try {
    await db.prepare(`
      ALTER TABLE Site ADD COLUMN verified INTEGER DEFAULT 0
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }
  
  try {
    await db.prepare(`
      ALTER TABLE Site ADD COLUMN verified_at DATETIME
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }

  try {
    await db.prepare(`
      ALTER TABLE Site ADD COLUMN embedScriptUrl TEXT
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }

  try {
    await db.prepare(`
      ALTER TABLE Site ADD COLUMN pendingScan INTEGER DEFAULT 0
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }

  // Free fallback (services/freeFallback.js): stamped when a site's paid plan ended and
  // it was moved to the Free plan because no other site on the account was using it.
  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN freeFallbackAt DATETIME`).run();
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN freeFallbackReason TEXT`).run();
  } catch (e) {
    // Column already exists, ignore
  }

  try {
    await db.prepare(`
      ALTER TABLE Site ADD COLUMN trialUsed INTEGER DEFAULT 0
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }

  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN platformSiteId TEXT`).run();
  } catch (_) {}

  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN complianceType TEXT`).run();
  } catch (_) {}

  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN platform TEXT`).run();
  } catch (_) {}

  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN isLegacy INTEGER DEFAULT 0`).run();
  } catch (_) {}

  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN legacySource TEXT`).run();
  } catch (_) {}

  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN customDomain TEXT`).run();
  } catch (_) {}

  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN stagingUrl TEXT`).run();
  } catch (_) {}

  // ── Custom domain learned after registration ───────────────────────────────
  // A site registered with its builder's staging URL (foo.webflow.io) keeps that
  // value in `domain` forever — it is UNIQUE NOT NULL and half the app keys off
  // it. When the customer later attaches a real domain to the SAME script, the
  // domain lands here instead. See services/domainResolver.js for how it is
  // proven to belong to the site before being written.
  try {
    // How customDomain was established: 'webflow_api' | 'framer_fid' |
    // 'migration' | 'manual'. Never blank once customDomain is set.
    await db.prepare(`ALTER TABLE Site ADD COLUMN customDomainSource TEXT`).run();
  } catch (_) {}

  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN customDomainDetectedAt DATETIME`).run();
  } catch (_) {}

  try {
    // Every OTHER domain the platform reports for this site, as a JSON array of
    // hostnames. Webflow projects routinely have several; they all serve the same
    // script and must all be authorized.
    await db.prepare(`ALTER TABLE Site ADD COLUMN additionalDomains TEXT`).run();
  } catch (_) {}

  try {
    // Hosts serving a translated copy of the site (e.g. Weglot's en.example.com),
    // as a JSON array of hostnames. Separate from additionalDomains because they
    // are plan-gated (paid plans, not Free) — see utils/domainValidate.js.
    await db.prepare(`ALTER TABLE Site ADD COLUMN languageDomains TEXT`).run();
  } catch (_) {}

  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN billingEmail TEXT`).run();
  } catch (_) {}

  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN webflowScriptId TEXT`).run();
  } catch (_) {}

  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN scanLimitNotifiedMonth TEXT`).run();
  } catch (_) {}

  try {
    // Loader version marker. Set to 'v2' when a (legacy) site installs the new
    // script + publishes so cdn.js serves the standard loader instead of loaderWebflow.
    await db.prepare(`ALTER TABLE Site ADD COLUMN version TEXT`).run();
  } catch (_) {}

  // ── Post-cancellation script presence ──────────────────────────────────────
  // Once a subscription's paid period lapses we re-check whether the ConsentBit
  // script is still in the site's <head>, so an operator can see who removed it
  // and who is still serving it unpaid. See services/subscriptionEndSweep.js.
  //
  // These are deliberately SEPARATE from verified / verified_at. Those record
  // that the script was once installed — history that must not be rewritten, and
  // that the banner=live filter and the version/loader logic both key off.
  try {
    // 'present' | 'removed' | 'unknown' (never checked, or checks inconclusive).
    await db.prepare(`ALTER TABLE Site ADD COLUMN scriptStatus TEXT`).run();
  } catch (_) {}

  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN scriptCheckedAt DATETIME`).run();
  } catch (_) {}

  try {
    // First time we concluded the script was gone. Left alone afterwards.
    await db.prepare(`ALTER TABLE Site ADD COLUMN scriptRemovedAt DATETIME`).run();
  } catch (_) {}

  try {
    // CONSECUTIVE unreachable checks (timeout / non-2xx). Reset to 0 whenever a
    // page loads. A site that merely blocks our fetcher looks identical to one
    // that was taken down, so removal is only concluded after several in a row.
    await db.prepare(`ALTER TABLE Site ADD COLUMN scriptCheckFailures INTEGER DEFAULT 0`).run();
  } catch (_) {}

  try {
    // When the "script removed" email went out for this site. Also the claim that
    // keeps it to one email per site (services/lifecycleEmails.js).
    await db.prepare(`ALTER TABLE Site ADD COLUMN scriptRemovedEmailAt DATETIME`).run();
  } catch (_) {}

  // Create Script table if it doesn't exist
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS Script (
      id TEXT PRIMARY KEY,
      siteId TEXT NOT NULL,
      scriptUrl TEXT NOT NULL,
      scriptType TEXT,
      category TEXT NOT NULL,
      provider TEXT,
      description TEXT,
      detected INTEGER DEFAULT 0,
      blocked INTEGER DEFAULT 1,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (siteId) REFERENCES Site(id) ON DELETE CASCADE
    )
  `).run();

  // Create unique index on siteId + scriptUrl for conflict resolution
  try {
    await db.prepare(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_script_site_url ON Script(siteId, scriptUrl)
    `).run();
  } catch (e) {
    // Index might already exist, ignore
  }

  // Create ScanHistory table
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS ScanHistory (
      id TEXT PRIMARY KEY,
      siteId TEXT NOT NULL,
      scanUrl TEXT,
      scriptsFound INTEGER DEFAULT 0,
      cookiesFound INTEGER DEFAULT 0,
      scanDuration INTEGER,
      scanStatus TEXT DEFAULT 'completed',
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (siteId) REFERENCES Site(id) ON DELETE CASCADE
    )
  `).run();

  // Add categories column to ScanHistory if not present (migration)
  try {
    await db.prepare(`ALTER TABLE ScanHistory ADD COLUMN categories TEXT`).run();
  } catch (e) {
    // Column already exists, ignore
  }

  // Create ScheduledScan table
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS ScheduledScan (
      id TEXT PRIMARY KEY,
      siteId TEXT NOT NULL,
      scheduledAt DATETIME NOT NULL,
      frequency TEXT DEFAULT 'once',
      isActive INTEGER DEFAULT 1,
      lastRunAt DATETIME,
      nextRunAt DATETIME,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (siteId) REFERENCES Site(id) ON DELETE CASCADE
    )
  `).run();

  // Create Cookie table
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS Cookie (
      id TEXT PRIMARY KEY,
      siteId TEXT NOT NULL,
      scanHistoryId TEXT,
      name TEXT NOT NULL,
      domain TEXT,
      path TEXT,
      category TEXT NOT NULL,
      provider TEXT,
      description TEXT,
      expires TEXT,
      httpOnly INTEGER DEFAULT 0,
      secure INTEGER DEFAULT 0,
      sameSite TEXT,
      firstSeenAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      lastSeenAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (siteId) REFERENCES Site(id) ON DELETE CASCADE,
      FOREIGN KEY (scanHistoryId) REFERENCES ScanHistory(id) ON DELETE SET NULL
    )
  `).run();

  // Create unique index on siteId + name + domain.
  // Domain is always stored as '' (never NULL) so plain column index works with ON CONFLICT.
  try {
    await db.prepare(`DROP INDEX IF EXISTS idx_cookie_site_name`).run();
  } catch (e) { /* ignore */ }
  try {
    await db.prepare(`DROP INDEX IF EXISTS idx_cookie_site_name_domain`).run();
  } catch (e) { /* ignore */ }
  try {
    await db.prepare(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cookie_site_name_domain
      ON Cookie(siteId, name, domain)
    `).run();
  } catch (e) {
    // Index might already exist, ignore
  }
  // Remove duplicate cookie rows — keep only the most recent per (siteId, name, domain)
  try {
    await db.prepare(`
      DELETE FROM Cookie
      WHERE id NOT IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY siteId, name, domain
            ORDER BY lastSeenAt DESC
          ) AS rn FROM Cookie
        ) WHERE rn = 1
      )
    `).run();
  } catch (e) { /* ignore — window functions may not be available on older D1 */ }

  // Cookie table migrations
  try {
    await db.prepare(`
      ALTER TABLE Cookie ADD COLUMN isExpected INTEGER DEFAULT 0
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    await db.prepare(`
      ALTER TABLE Cookie ADD COLUMN source TEXT
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }

  // Create BannerCustomization table
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS BannerCustomization (
      id TEXT PRIMARY KEY,
      siteId TEXT NOT NULL UNIQUE,
      position TEXT DEFAULT 'bottom-left',
      backgroundColor TEXT DEFAULT '#ffffff',
      textColor TEXT DEFAULT '#334155',
      headingColor TEXT DEFAULT '#0f172a',
      acceptButtonBg TEXT DEFAULT '#0284c7',
      acceptButtonText TEXT DEFAULT '#ffffff',
      rejectButtonBg TEXT DEFAULT '#ffffff',
      rejectButtonText TEXT DEFAULT '#334155',
      customiseButtonBg TEXT DEFAULT '#ffffff',
      customiseButtonText TEXT DEFAULT '#334155',
      saveButtonBg TEXT DEFAULT '#ffffff',
      saveButtonText TEXT DEFAULT '#334155',
      backButtonBg TEXT DEFAULT '#ffffff',
      backButtonText TEXT DEFAULT '#334155',
      doNotSellButtonBg TEXT DEFAULT '#ffffff',
      doNotSellButtonText TEXT DEFAULT '#334155',
      privacyPolicyUrl TEXT,
      bannerBorderRadius TEXT DEFAULT '0.375rem',
      buttonBorderRadius TEXT DEFAULT '0.375rem',
      stopScroll INTEGER DEFAULT 0,
      footerLink INTEGER DEFAULT 0,
      animationEnabled INTEGER DEFAULT 1,
      preferencePosition TEXT DEFAULT 'center',
      centerAnimationDirection TEXT DEFAULT 'fade',
      language TEXT DEFAULT 'en',
      autoDetectLanguage INTEGER DEFAULT 0,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      contentEditedFromWebapp INTEGER DEFAULT 0,
      FOREIGN KEY (siteId) REFERENCES Site(id) ON DELETE CASCADE
    )
  `).run();

  // Migration: Add animation columns if they don't exist
  try {
    await db.prepare(`
      ALTER TABLE BannerCustomization ADD COLUMN animationEnabled INTEGER DEFAULT 1
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    await db.prepare(`
      ALTER TABLE BannerCustomization ADD COLUMN preferencePosition TEXT DEFAULT 'right'
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    await db.prepare(`
      ALTER TABLE BannerCustomization ADD COLUMN centerAnimationDirection TEXT DEFAULT 'bottom'
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    await db.prepare(`
      ALTER TABLE BannerCustomization ADD COLUMN language TEXT DEFAULT 'en'
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    await db.prepare(`
      ALTER TABLE BannerCustomization ADD COLUMN autoDetectLanguage INTEGER DEFAULT 0
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    await db.prepare(`
      ALTER TABLE BannerCustomization ADD COLUMN translations TEXT
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    await db.prepare(`
      ALTER TABLE BannerCustomization ADD COLUMN cookieExpirationDays INTEGER DEFAULT 30
    `).run();
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    await db.prepare(`ALTER TABLE BannerCustomization ADD COLUMN showBannerLogo INTEGER DEFAULT 1`).run();
  } catch (e) { /* Column already exists */ }
  try {
    await db.prepare(`ALTER TABLE BannerCustomization ADD COLUMN bannerLogoPosition TEXT DEFAULT 'left'`).run();
  } catch (e) { /* Column already exists */ }
  try {
    await db.prepare(`ALTER TABLE BannerCustomization ADD COLUMN configJson TEXT`).run();
  } catch (e) { /* Column already exists */ }
  try {
    await db.prepare(`ALTER TABLE BannerCustomization ADD COLUMN contentEditedFromWebapp INTEGER DEFAULT 0`).run();
  } catch (e) { /* Column already exists */ }
  // "Powered by ConsentBit" footer on the preference banner. 0 = shown (default),
  // 1 = removed. Growth-plan entitlement — gated in handlers/bannerCustomization.js
  // on save and re-checked against the live plan in handlers/cdnM.js on serve.
  try {
    await db.prepare(`ALTER TABLE BannerCustomization ADD COLUMN hideBranding INTEGER DEFAULT 0`).run();
  } catch (e) { /* Column already exists */ }

  // Consent table (for consent logs)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS Consent (
      id TEXT PRIMARY KEY,
      siteId TEXT NOT NULL,
      deviceId TEXT,
      ipAddress TEXT,
      userAgent TEXT,
      country TEXT,
      region TEXT,
      is_eu INTEGER DEFAULT 0,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      regulation TEXT,
      bannerType TEXT,
      consentMethod TEXT,
      status TEXT,
      expiresAt DATETIME,
      consent_categories TEXT,
      tcf_version INTEGER,
      tcf_cmp_id INTEGER,
      tcf_cmp_version INTEGER,
      tcf_consent_screen INTEGER,
      tcf_consent_language TEXT,
      tcf_vendor_list_version INTEGER,
      tcf_use_non_standard_texts INTEGER DEFAULT 0,
      tcf_purpose_one_treatment INTEGER DEFAULT 0,
      tcf_publisher_cc TEXT,
      tcf_purposes_consent TEXT,
      tcf_purposes_li TEXT,
      tcf_special_purposes TEXT,
      tcf_features TEXT,
      tcf_special_features TEXT,
      tcf_vendors_consent TEXT,
      tcf_vendors_li TEXT,
      tcf_publisher_restrictions TEXT,
      tcf_core_string TEXT,
      tcf_publisher_string TEXT,
      domain TEXT,
      FOREIGN KEY (siteId) REFERENCES Site(id) ON DELETE CASCADE
    )
  `).run();
  try {
    await db.prepare(`ALTER TABLE Consent ADD COLUMN consent_categories TEXT`).run();
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    await db.prepare(`ALTER TABLE Consent ADD COLUMN domain TEXT`).run();
  } catch (e) {
    // Column already exists, ignore
  }

  // Jurisdiction + proof columns. Purely additive; each guarded independently so
  // one failure cannot abort the rest.
  //
  // `regulation` is deliberately left alone — dashboards, exports and the legacy
  // path all read it, and it only ever holds 'gdpr' or 'ccpa'. `law` is the new,
  // correct field: it names the actual statute (LGPD, PDPA_SG, VCDPA…), which is
  // what a regulator enquiry asks for.
  //
  // `consent_language` matters because the served language is now decided per
  // request rather than being a static site setting, so the row is the only place
  // that fact survives. Under LGPD art. 8 §2 the burden of proving consent sits
  // with the controller, and "informed" is unprovable without knowing which
  // language the visitor actually read.
  for (const [name, type] of [
    ['law', 'TEXT'],
    ['law_resolved', 'INTEGER DEFAULT 0'],
    ['consent_language', 'TEXT'],
    ['consent_model', 'TEXT'],
    ['notice_version', 'TEXT'],
    ['policy_version', 'TEXT'],
    ['lang_wanted', 'TEXT'],
  ]) {
    try {
      await db.prepare(`ALTER TABLE Consent ADD COLUMN ${name} ${type}`).run();
    } catch (e) {
      // Column already exists, ignore
    }
  }

  // PromoCode: for Pro Plan single (monthly/yearly) discounts
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS PromoCode (
      id TEXT PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      productType TEXT NOT NULL DEFAULT 'pro_single',
      discountType TEXT NOT NULL DEFAULT 'percent',
      discountValue INTEGER NOT NULL,
      stripeCouponId TEXT,
      validFrom DATETIME,
      validUntil DATETIME,
      maxRedemptions INTEGER,
      redemptionCount INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  try {
    await db.prepare(`ALTER TABLE PromoCode ADD COLUMN stripeCouponId TEXT`).run();
  } catch (e) {}

  // Subscription: Stripe subscription linked to organization
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS Subscription (
      id TEXT PRIMARY KEY,
      organizationId TEXT NOT NULL,
      stripeSubscriptionId TEXT UNIQUE,
      stripeCustomerId TEXT,
      stripePriceId TEXT,
      planType TEXT NOT NULL DEFAULT 'single',
      interval TEXT NOT NULL DEFAULT 'monthly',
      status TEXT NOT NULL DEFAULT 'active',
      currentPeriodStart DATETIME,
      currentPeriodEnd DATETIME,
      cancelAtPeriodEnd INTEGER DEFAULT 0,
      canceledAt DATETIME,
      promoCodeId TEXT,
      amountCents INTEGER,
      licenseKey TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  try {
    await db.prepare(`ALTER TABLE Subscription ADD COLUMN licenseKey TEXT`).run();
  } catch (e) {}
  try {
    await db.prepare(`ALTER TABLE Subscription ADD COLUMN siteId TEXT`).run();
  } catch (e) {}
  try {
    await db.prepare(`ALTER TABLE Subscription ADD COLUMN licenseKeys TEXT`).run();
  } catch (e) {}
  try {
    await db.prepare(`ALTER TABLE Subscription ADD COLUMN quantity INTEGER`).run();
  } catch (e) {}
  try {
    await db.prepare(`ALTER TABLE Subscription ADD COLUMN cancelledLicenseKeys TEXT`).run();
  } catch (e) {}
  try {
    await db.prepare(`ALTER TABLE Subscription ADD COLUMN licenseKeySites TEXT`).run();
  } catch (e) {}
  try {
    await db.prepare(`ALTER TABLE Subscription ADD COLUMN planId TEXT`).run();
  } catch (e) {}
  try {
    await db.prepare(`ALTER TABLE Subscription ADD COLUMN migratedSubId TEXT`).run();
  } catch (e) {}
  try {
    await db.prepare(`ALTER TABLE Subscription ADD COLUMN stripeItemId TEXT`).run();
  } catch (e) {}
  try {
    // When the paid period actually LAPSED — distinct from canceledAt, which is
    // when the customer pressed cancel. Between the two they are still entitled
    // to the banner. Stamped once by services/subscriptionEndSweep.js, and its
    // NULL-ness is what stops that sweep re-processing the same subscription.
    await db.prepare(`ALTER TABLE Subscription ADD COLUMN endedAt DATETIME`).run();
  } catch (e) {}
  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_sub_migratedSubId ON Subscription(migratedSubId)`).run();
  } catch (e) {}

  // Plan: pricing tiers for Upgrade tab (Free, Basic, Essential, Growth)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS Plan (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      monthlyAmountCents INTEGER NOT NULL,
      yearlyAmountCents INTEGER NOT NULL,
      yearlyTotalCents INTEGER NOT NULL,
      domainsIncluded INTEGER NOT NULL,
      scansIncluded INTEGER NOT NULL,
      pageviewsIncluded INTEGER NOT NULL,
      extraScansPriceCentsPerUnit INTEGER,
      extraPageviewsPriceCentsPerUnit INTEGER,
      trialDays INTEGER DEFAULT 0,
      hasIabTcf INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  // PageviewUsage: monthly pageview counts per site
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS PageviewUsage (
      id TEXT PRIMARY KEY,
      siteId TEXT NOT NULL,
      yearMonth TEXT NOT NULL,
      pageviewCount INTEGER NOT NULL DEFAULT 0,
      blockedPageviewCount INTEGER NOT NULL DEFAULT 0,
      dailyCounts TEXT,
      dailyBlockedCounts TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(siteId, yearMonth)
    )
  `).run();
  try {
    await db.prepare(`ALTER TABLE Subscription ADD COLUMN planId TEXT`).run();
  } catch (e) {}

  // Plan: pricing tiers for Upgrade tab (Free, Basic, Essential, Growth)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS Plan (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      monthlyAmountCents INTEGER NOT NULL,
      yearlyAmountCents INTEGER NOT NULL,
      yearlyTotalCents INTEGER NOT NULL,
      domainsIncluded INTEGER NOT NULL,
      scansIncluded INTEGER NOT NULL,
      pageviewsIncluded INTEGER NOT NULL,
      extraScansPriceCentsPerUnit INTEGER,
      extraPageviewsPriceCentsPerUnit INTEGER,
      trialDays INTEGER DEFAULT 0,
      hasIabTcf INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  // PageviewUsage: monthly pageview counts per site
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS PageviewUsage (
      id TEXT PRIMARY KEY,
      siteId TEXT NOT NULL,
      yearMonth TEXT NOT NULL,
      pageviewCount INTEGER NOT NULL DEFAULT 0,
      blockedPageviewCount INTEGER NOT NULL DEFAULT 0,
      dailyCounts TEXT,
      dailyBlockedCounts TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(siteId, yearMonth)
    )
  `).run();

  // Pageviews that arrived AFTER the org blew its monthly quota. Tracked separately
  // so pageviewCount keeps its "billable / counts against the plan" meaning — billing,
  // the metered Stripe report and the limit gate all read pageviewCount and must not
  // see over-quota traffic. This column is internal reporting only.
  try {
    await db.prepare(`ALTER TABLE PageviewUsage ADD COLUMN blockedPageviewCount INTEGER NOT NULL DEFAULT 0`).run();
  } catch (e) {}

  // Per-day breakdown of the two counters above, as JSON keyed month -> day -> count:
  //   {"2026-08": {"01": 412, "02": 388}}
  // The month key is redundant with the yearMonth column, but it makes each blob
  // self-describing when rows are dumped or merged across months.
  //
  // Deliberately a JSON column on the EXISTING monthly row rather than a separate
  // daily table: the row is already written on every pageview, so this rides along
  // on that same UPDATE and costs no extra row writes on the hottest path in the
  // system. Keying the row by (siteId, yearMonth) also caps each blob at 31 keys and
  // rolls it over for free — a single all-months blob per site would be re-serialised
  // in full on every view, which is write amplification that grows without bound.
  //
  // Both are nullable with no default: rows written before this shipped have no daily
  // history and must stay distinguishable from a month that genuinely saw no traffic.
  try {
    await db.prepare(`ALTER TABLE PageviewUsage ADD COLUMN dailyCounts TEXT`).run();
  } catch (e) {}
  try {
    await db.prepare(`ALTER TABLE PageviewUsage ADD COLUMN dailyBlockedCounts TEXT`).run();
  } catch (e) {}

  // ScanUsage: monthly scan counts per site (counter table — avoids COUNT(*) on ScanHistory)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS ScanUsage (
      id TEXT PRIMARY KEY,
      siteId TEXT NOT NULL,
      yearMonth TEXT NOT NULL,
      scanCount INTEGER NOT NULL DEFAULT 0,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(siteId, yearMonth)
    )
  `).run();

  // One-time backfill: populate ScanUsage from existing ScanHistory records.
  // Runs only when ScanUsage is empty (first deploy after table creation).
  try {
    const existing = await db.prepare('SELECT COUNT(*) AS cnt FROM ScanUsage').first();
    if (Number(existing?.cnt ?? 0) === 0) {
      await db.prepare(`
        INSERT OR IGNORE INTO ScanUsage (id, siteId, yearMonth, scanCount, createdAt, updatedAt)
        SELECT
          siteId || ':' || strftime('%Y-%m', createdAt),
          siteId,
          strftime('%Y-%m', createdAt),
          COUNT(*),
          MIN(createdAt),
          MAX(createdAt)
        FROM ScanHistory
        GROUP BY siteId, strftime('%Y-%m', createdAt)
      `).run();
    }
  } catch (e) {
    console.warn('[ensureSchema] ScanUsage backfill failed', e?.message);
  }

  // LicenseActivation: maps license key to site (for quantity plan keys activated via add-site flow)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS LicenseActivation (
      licenseKey TEXT PRIMARY KEY,
      siteId TEXT NOT NULL,
      organizationId TEXT NOT NULL,
      subscriptionId TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (siteId) REFERENCES Site(id) ON DELETE CASCADE
    )
  `).run();


  // PaymentEvent: declined payments, retries, cancellations for audit
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS PaymentEvent (
      id TEXT PRIMARY KEY,
      subscriptionId TEXT,
      organizationId TEXT,
      eventType TEXT NOT NULL,
      stripeEventId TEXT,
      stripeInvoiceId TEXT,
      amountCents INTEGER,
      attemptCount INTEGER,
      nextRetryAt DATETIME,
      failureReason TEXT,
      rawPayload TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  // ProcessedPaymentIntent: idempotency for payment_intent.succeeded (avoid double-enqueue)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS ProcessedPaymentIntent (
      paymentIntentId TEXT PRIMARY KEY,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  // SentPaymentFailureEmail: idempotency + scheduling for dunning emails. Stripe
  // retries an invoice up to 8 times and re-delivers each webhook until we 2xx,
  // so without this a customer received ~20+ identical "final notice" mails per
  // invoice. The (invoiceId, reminderNumber) PK caps it at one email per tier —
  // 3 per invoice, no matter how many attempts or re-deliveries. The recipient is
  // stored so the cron can send reminder 3 later without re-deriving it.
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS SentPaymentFailureEmail (
      invoiceId TEXT NOT NULL,
      reminderNumber INTEGER NOT NULL,
      recipientEmail TEXT,
      recipientName TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (invoiceId, reminderNumber)
    )
  `).run();

  // SubscriptionQueue: pending bulk licenses; cron creates one Stripe subscription per row, deletes on success
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS SubscriptionQueue (
      id TEXT PRIMARY KEY,
      organizationId TEXT NOT NULL,
      stripeCustomerId TEXT NOT NULL,
      licenseKey TEXT UNIQUE NOT NULL,
      recurringPriceId TEXT NOT NULL,
      interval TEXT NOT NULL DEFAULT 'monthly',
      trialEnd INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      stripeSubscriptionId TEXT,
      errorMessage TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  // Seed default Upgrade plans
  await ensureDefaultPlans(db);

  // User: id, email, name, passwordHash (salted PBKDF2)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS User (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT,
      passwordHash TEXT NOT NULL,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  // Backwards-compatible migrations for auth columns
  try {
    await db.prepare('ALTER TABLE User ADD COLUMN name TEXT').run();
  } catch (e) {}
  try {
    await db.prepare('ALTER TABLE User ADD COLUMN passwordHash TEXT').run();
  } catch (e) {}
  // Some earlier schemas used snake_case password_hash with NOT NULL constraint.
  // Ensure the column exists and is kept in sync with passwordHash so inserts don't fail.
  try {
    await db.prepare('ALTER TABLE User ADD COLUMN password_hash TEXT').run();
  } catch (e) {}
  try {
    await db
      .prepare('UPDATE User SET password_hash = passwordHash WHERE password_hash IS NULL AND passwordHash IS NOT NULL')
      .run();
  } catch (e) {}

  // Session: for auth cookie
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS Session (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      expiresAt DATETIME NOT NULL,
      FOREIGN KEY (userId) REFERENCES User(id)
    )
  `).run();

  // One-time email verification codes (passwordless login/signup)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS EmailVerificationCode (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      purpose TEXT NOT NULL, -- 'login' | 'signup'
      codeHash TEXT NOT NULL,
      name TEXT, -- only for signup
      passwordHash TEXT, -- PBKDF2 hash of a signup password, moved to User on verify
      attempts INTEGER DEFAULT 0,
      consumedAt DATETIME,
      expiresAt DATETIME NOT NULL,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_evc_email_purpose_created ON EmailVerificationCode(email, purpose, createdAt)`).run();
  } catch (e) {}
  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_evc_expires ON EmailVerificationCode(expiresAt)`).run();
  } catch (e) {}
  // A signup password is hashed at request-code time and parked here until the OTP is
  // verified, so the plaintext is never written to the database and the User row gets a
  // finished PBKDF2 hash the moment the account is created.
  try {
    await db.prepare(`ALTER TABLE EmailVerificationCode ADD COLUMN passwordHash TEXT`).run();
  } catch (e) {
    // Column already exists, ignore
  }

  // Account ownership transfer — a pending request that must be authorized by the
  // CURRENT owner (link emailed to the old email) before the account's email/name
  // is renamed in place to the new owner.
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS OwnershipTransfer (
      id TEXT PRIMARY KEY,            -- token id (public, appears in the URL)
      userId TEXT NOT NULL,          -- account being transferred (current owner user id)
      currentEmail TEXT NOT NULL,    -- snapshot of the old owner email at request time
      newEmail TEXT NOT NULL,        -- target owner email
      newName TEXT,                  -- target owner name
      tokenHash TEXT NOT NULL,       -- sha256 of the secret half of the token
      status TEXT NOT NULL DEFAULT 'pending', -- pending | authorized | cancelled
      attempts INTEGER DEFAULT 0,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      expiresAt DATETIME NOT NULL,
      authorizedAt DATETIME,
      FOREIGN KEY (userId) REFERENCES User(id)
    )
  `).run();
  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_ownership_user_status ON OwnershipTransfer(userId, status)`).run();
  } catch (e) {}
  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_ownership_expires ON OwnershipTransfer(expiresAt)`).run();
  } catch (e) {}

  // Organization + OrganizationMember
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS Organization (
      id TEXT PRIMARY KEY,
      ownerUserId TEXT NOT NULL,
      name TEXT NOT NULL,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (ownerUserId) REFERENCES User(id)
    )
  `).run();
  try { await db.prepare(`ALTER TABLE Organization ADD COLUMN updatedAt DATETIME`).run(); } catch (_) {}
  try { await db.prepare(`ALTER TABLE Organization ADD COLUMN userId TEXT`).run(); } catch (_) {}
  try { await db.prepare(`ALTER TABLE OrganizationMember ADD COLUMN createdAt DATETIME`).run(); } catch (_) {}
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS OrganizationMember (
      organizationId TEXT NOT NULL,
      userId TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      joinedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (organizationId, userId),
      FOREIGN KEY (organizationId) REFERENCES Organization(id),
      FOREIGN KEY (userId) REFERENCES User(id)
    )
  `).run();

  // Feedback submitted by users from the dashboard
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS Feedback (
      id TEXT PRIMARY KEY,
      userId TEXT,
      message TEXT NOT NULL,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (userId) REFERENCES User(id) ON DELETE SET NULL
    )
  `).run();
  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_feedback_created ON Feedback(createdAt DESC)`).run();
  } catch (e) {}

  // Legacy user/site tagging — purely additive columns, safe to run on existing tables
  try { await db.prepare(`ALTER TABLE User ADD COLUMN isLegacy INTEGER DEFAULT 0`).run(); } catch (e) {}
  try { await db.prepare(`ALTER TABLE Site ADD COLUMN isLegacy INTEGER DEFAULT 0`).run(); } catch (e) {}
  try { await db.prepare(`ALTER TABLE Site ADD COLUMN legacySource TEXT`).run(); } catch (e) {}
  try { await db.prepare(`ALTER TABLE User ADD COLUMN billingEmail TEXT`).run(); } catch (e) {}

  // signupSource — where this ACCOUNT was actually created: 'webapp' | 'webflow' | 'framer'.
  // Positive attribution only. NULL means "created before this column existed, or by a path that
  // cannot prove the origin" — it must never be read as 'webapp'. Site.platform stays NULL for
  // webapp sites, so on its own it cannot tell "signed up in the webapp" apart from "we don't
  // know"; this column is the single place that distinction is recorded.
  try { await db.prepare(`ALTER TABLE User ADD COLUMN signupSource TEXT`).run(); } catch (e) {}

  // emailVerifiedAt — ISO timestamp, NULL means "not proven". Only the direct
  // password-signup path (/api/auth/signup) can create a NULL row: the OTP flow proves
  // the address by definition, so it stamps this at creation.
  //
  // The backfill is load-bearing. Every account that existed before this column would
  // otherwise read as unverified and be locked out of paid checkout, so they are
  // grandfathered to their own createdAt on the migration that adds the column. It runs
  // once — after the ALTER succeeds there are no NULL rows left to catch, and later
  // NULLs are genuinely-unverified new signups.
  let addedEmailVerifiedAt = false;
  try {
    await db.prepare(`ALTER TABLE User ADD COLUMN emailVerifiedAt TEXT`).run();
    addedEmailVerifiedAt = true;
  } catch (e) {}
  if (addedEmailVerifiedAt) {
    try {
      await db.prepare(`UPDATE User SET emailVerifiedAt = COALESCE(createdAt, datetime('now')) WHERE emailVerifiedAt IS NULL`).run();
    } catch (e) {}
  }

  // Emailed verification links. Mirrors OwnershipTransfer: the row holds only a SHA-256
  // of the secret, so a database read cannot be replayed as a valid link.
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS EmailVerificationToken (
        id TEXT PRIMARY KEY,
        userId TEXT NOT NULL,
        email TEXT NOT NULL,
        tokenHash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        createdAt TEXT NOT NULL,
        expiresAt TEXT NOT NULL,
        usedAt TEXT
      )
    `).run();
  } catch (e) {}
  try { await db.prepare(`CREATE INDEX IF NOT EXISTS idx_email_verif_user ON EmailVerificationToken(userId, status)`).run(); } catch (e) {}
  try { await db.prepare(`CREATE INDEX IF NOT EXISTS idx_email_verif_expires ON EmailVerificationToken(expiresAt)`).run(); } catch (e) {}

  // ── Webflow App OAuth (Data Client) ──────────────────────────────────────
  // Short-lived CSRF state issued in /authorize and consumed in /callback.
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS WebflowOAuthState (
      state TEXT PRIMARY KEY,
      returnTo TEXT,
      expiresAt DATETIME NOT NULL,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_wf_oauth_state_expires ON WebflowOAuthState(expiresAt)`).run();
  } catch (e) {}

  // One row per authorizing Webflow user — the access token + metadata.
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS WebflowOAuthToken (
      userKey TEXT PRIMARY KEY,
      accessToken TEXT NOT NULL,
      tokenType TEXT,
      scope TEXT,
      authorizedBy TEXT, -- JSON blob from /v2/token/authorized_by
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  // Per-site index — given a Webflow site id, find its token quickly.
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS WebflowOAuthSite (
      siteId TEXT PRIMARY KEY,
      userKey TEXT,
      accessToken TEXT NOT NULL,
      displayName TEXT,
      shortName TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_wf_oauth_site_userkey ON WebflowOAuthSite(userKey)`).run();
  } catch (e) {}

  // Stamp the version LAST, and only on a clean run. If any statement above threw,
  // we never get here, the marker stays absent/stale, and the next cold start
  // correctly replays the whole migration instead of assuming it succeeded.
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS SchemaVersion (
      id INTEGER PRIMARY KEY,
      version INTEGER NOT NULL,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  await db
    .prepare(
      `INSERT INTO SchemaVersion (id, version, updatedAt) VALUES (1, ?1, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET version = ?1, updatedAt = datetime('now')`,
    )
    .bind(SCHEMA_VERSION)
    .run();

}

// ---------------------------------------------------------------------------
// Legacy user seed — imports KV-era paid users into D1
// Idempotent: keyed by stripeSubscriptionId; safe to run on every cold start.
// ---------------------------------------------------------------------------
// Legacy migration — reads all entries from KV stores + LEGACY_DB and upserts
// into CONSENT_WEBAPP without duplicates.
// ---------------------------------------------------------------------------

function normalizeDomainStr(raw) {
  return (raw || '').replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase().trim();
}

/**
 * Collect every entry from a KV namespace (handles cursor pagination).
 * Returns array of { domain, email, subscriptionId, customerId, status, active, legacySource }.
 */
async function collectKvEntries(kv, legacySource) {
  if (!kv) return [];
  const entries = [];
  let cursor = undefined;
  let done = false;
  while (!done) {
    const listResult = cursor
      ? await kv.list({ cursor })
      : await kv.list();
    for (const key of listResult.keys || []) {
      try {
        const raw = await kv.get(key.name, { type: 'json' });
        if (!raw || !raw.email) continue;
        if (raw.active === false || raw.active === 0) continue; // skip inactive
        if (raw.migratedToWebapp === true) continue;            // skip already migrated
        entries.push({
          domain: normalizeDomainStr(key.name),
          email: (raw.email || '').trim().toLowerCase(),
          subscriptionId: raw.subscriptionId || raw.subscription_id || null,
          customerId: raw.customerId || raw.customer_id || null,
          status: raw.status || 'complete',
          active: raw.active !== false,
          legacySource,
        });
      } catch (err) {
        console.warn(`[collectKvEntries] Failed to read KV key "${key.name}":`, err?.message);
      }
    }
    done = listResult.list_complete !== false;
    cursor = listResult.cursor;
  }
  return entries;
}

/**
 * Enrich a KV entry with richer data from consentbit-licenses (LEGACY_DB).
 * Falls back to KV values if LEGACY_DB is unavailable or has no matching row.
 */
async function enrichFromLegacyDb(legacyDb, entry) {
  if (!legacyDb) return entry;
  try {
    const legacySub = await legacyDb
      .prepare(
        `SELECT * FROM subscriptions WHERE user_email = ?1
         ORDER BY created_at DESC LIMIT 1`
      )
      .bind(entry.email)
      .first();

    if (!legacySub) return entry;

    const subId = legacySub.subscription_id || entry.subscriptionId;
    const custId = legacySub.customer_id || entry.customerId;
    const interval = legacySub.billing_period || 'monthly';
    const status = legacySub.status || entry.status;
    const cancelAtPeriodEnd = legacySub.cancel_at_period_end ? 1 : 0;

    const legacySite = subId
      ? await legacyDb
          .prepare(`SELECT * FROM sites WHERE subscription_id = ?1 ORDER BY created_at DESC LIMIT 1`)
          .bind(subId)
          .first()
      : null;

    const domain = legacySite?.site_domain
      ? normalizeDomainStr(legacySite.site_domain)
      : entry.domain;
    const legacySource = legacySite?.platform || entry.legacySource;

    const legacyLicense = subId
      ? await legacyDb
          .prepare(`SELECT license_key FROM licenses WHERE subscription_id = ?1 AND status = 'active' LIMIT 1`)
          .bind(subId)
          .first()
      : null;

    return {
      ...entry,
      domain,
      subscriptionId: subId,
      customerId: custId,
      legacySource,
      interval,
      status,
      cancelAtPeriodEnd,
      licenseKey: legacyLicense?.license_key || null,
    };
  } catch (err) {
    console.warn(`[enrichFromLegacyDb] lookup failed for ${entry.email}:`, err?.message);
    return entry;
  }
}

/**
 * Upsert one legacy entry into CONSENT_WEBAPP.
 * - No duplicate users: reuse existing, mark isLegacy=1 on both
 * - No duplicate sites: if same user owns the domain, tag isLegacy=1; if different owner, create legacy. prefix twin
 * - No duplicate subscriptions: keyed on stripeSubscriptionId
 */
export async function upsertLegacyEntry(db, entry, now) {
  const { email, domain, subscriptionId, customerId, legacySource, interval, status, cancelAtPeriodEnd, licenseKey } = entry;

  if (!email || !subscriptionId) return { skipped: true, reason: 'missing email or subscriptionId' };

  // Skip if subscription already recorded
  const existingSub = await db
    .prepare('SELECT id FROM Subscription WHERE stripeSubscriptionId = ?1')
    .bind(subscriptionId)
    .first();
  if (existingSub) return { skipped: true, reason: 'subscription already exists' };

  // ── 1. User ───────────────────────────────────────────────────────────────
  let existingUser = await db
    .prepare('SELECT * FROM User WHERE email = ?1')
    .bind(email)
    .first();

  let userId;
  if (existingUser) {
    userId = existingUser.id;
    // User exists in new webapp — mark as both legacy AND new (isLegacy=1 means "has legacy history")
    await db
      .prepare(`UPDATE User SET isLegacy = 1, updatedAt = ?1 WHERE id = ?2`)
      .bind(now, userId)
      .run();
  } else {
    userId = crypto.randomUUID();
    const nameGuess = email.split('@')[0];
    try {
      await db
        .prepare(
          `INSERT INTO User (id, email, name, passwordHash, password_hash, isLegacy, createdAt, updatedAt)
           VALUES (?1, ?2, ?3, 'legacy:no-password', 'legacy:no-password', 1, ?4, ?4)`
        )
        .bind(userId, email, nameGuess, now)
        .run();
    } catch {
      await db
        .prepare(
          `INSERT INTO User (id, email, name, passwordHash, isLegacy, createdAt, updatedAt)
           VALUES (?1, ?2, ?3, 'legacy:no-password', 1, ?4, ?4)`
        )
        .bind(userId, email, nameGuess, now)
        .run();
    }
  }

  // ── 2. Organization ───────────────────────────────────────────────────────
  let org = await db
    .prepare('SELECT * FROM Organization WHERE ownerUserId = ?1')
    .bind(userId)
    .first();
  let orgId;
  if (org) {
    orgId = org.id;
  } else {
    orgId = crypto.randomUUID();
    const orgName = `${email.split('@')[0]}'s Organization`;
    await db
      .prepare(`INSERT INTO Organization (id, ownerUserId, name, createdAt, updatedAt) VALUES (?1, ?2, ?3, ?4, ?4)`)
      .bind(orgId, userId, orgName, now)
      .run();
    await db
      .prepare(`INSERT OR IGNORE INTO OrganizationMember (organizationId, userId, role, joinedAt) VALUES (?1, ?2, 'owner', ?3)`)
      .bind(orgId, userId, now)
      .run();
  }

  // ── 3. Site ───────────────────────────────────────────────────────────────
  const canonicalDomain = normalizeDomainStr(domain);
  const existingSite = await db
    .prepare('SELECT * FROM Site WHERE domain = ?1')
    .bind(canonicalDomain)
    .first();

  let siteId;
  if (existingSite) {
    const ownedByThisUser = existingSite.organizationId &&
      String(existingSite.organizationId) === String(orgId);

    if (ownedByThisUser) {
      // Same user registered this domain via the new webapp — tag it as legacy too
      siteId = existingSite.id;
      await db
        .prepare(`UPDATE Site SET isLegacy = 1, legacySource = ?1, updatedAt = ?2 WHERE id = ?3`)
        .bind(legacySource || 'kv', now, siteId)
        .run();
    } else {
      // Owned by a different user — create a legacy-prefixed twin; don't touch the existing site
      const legacyDomain = `legacy.${canonicalDomain}`;
      const twin = await db.prepare('SELECT id FROM Site WHERE domain = ?1').bind(legacyDomain).first();
      if (twin) {
        siteId = twin.id;
      } else {
        siteId = crypto.randomUUID();
        await db
          .prepare(
            `INSERT INTO Site (id, organizationId, name, domain, cdnScriptId, apiKey, isLegacy, legacySource, createdAt, updatedAt)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?8)`
          )
          .bind(siteId, orgId, canonicalDomain, legacyDomain, crypto.randomUUID(), crypto.randomUUID(), legacySource || 'kv', now)
          .run();
      }
    }
  } else {
    siteId = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO Site (id, organizationId, name, domain, cdnScriptId, apiKey, isLegacy, legacySource, createdAt, updatedAt)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?8)`
      )
      .bind(siteId, orgId, canonicalDomain, canonicalDomain, crypto.randomUUID(), crypto.randomUUID(), legacySource || 'kv', now)
      .run();
  }

  // ── 4. Subscription ───────────────────────────────────────────────────────
  const subId = crypto.randomUUID();
  await db
    .prepare(
      `INSERT OR IGNORE INTO Subscription
         (id, organizationId, siteId, stripeSubscriptionId, stripeCustomerId, planType, interval, status, cancelAtPeriodEnd, licenseKey, createdAt, updatedAt)
       VALUES (?1, ?2, ?3, ?4, ?5, 'single', ?6, ?7, ?8, ?9, ?10, ?10)`
    )
    .bind(subId, orgId, siteId, subscriptionId, customerId || null, interval || 'monthly', status || 'active', cancelAtPeriodEnd ? 1 : 0, licenseKey || null, now)
    .run();

  return { skipped: false, userId, orgId, siteId, domain: canonicalDomain };
}

/**
 * Full legacy migration.
 * Reads every entry from ACTIVE_SITES_CONSENTBIT (webflow) and
 * ACTIVE_SITES_CONSENTBIT_FRAMER (framer), enriches each with LEGACY_DB data,
 * then upserts into CONSENT_WEBAPP — no duplicates, fully idempotent.
 *
 * @param {D1Database}   db       CONSENT_WEBAPP binding
 * @param {KVNamespace}  kvWebflow  ACTIVE_SITES_CONSENTBIT binding
 * @param {KVNamespace}  kvFramer   ACTIVE_SITES_CONSENTBIT_FRAMER binding
 * @param {D1Database}   legacyDb   LEGACY_DB (consentbit-licenses) binding, optional
 */
export async function migrateLegacyUsers(db, kvWebflow, kvFramer, legacyDb = null, limit = 0) {
  const now = new Date().toISOString();
  const results = { migrated: [], skipped: [], errors: [], remaining: 0 };

  // Collect all pending (not yet migrated, active only) entries from both KVs
  const [webflowEntries, framerEntries] = await Promise.all([
    collectKvEntries(kvWebflow, 'webflow'),
    collectKvEntries(kvFramer, 'framer'),
  ]);

  // Deduplicate across KVs by subscriptionId — same user may appear in both
  const seen = new Set();
  const allEntries = [];
  for (const entry of [...webflowEntries, ...framerEntries]) {
    const key = entry.subscriptionId || `${entry.email}::${entry.domain}`;
    if (seen.has(key)) continue;
    seen.add(key);
    allEntries.push(entry);
  }

  // Apply batch limit if set
  const batchSize = limit > 0 ? limit : allEntries.length;
  const batch = allEntries.slice(0, batchSize);
  results.remaining = allEntries.length - batch.length;

  // Map KV key → which namespace it came from so we can write the tag back
  const kvByKey = new Map();
  for (const e of webflowEntries) kvByKey.set(e.domain, { kv: kvWebflow, entry: e });
  for (const e of framerEntries)  kvByKey.set(e.domain, { kv: kvFramer,  entry: e });

  for (const entry of batch) {
    try {
      const enriched = await enrichFromLegacyDb(legacyDb, entry);
      const result = await upsertLegacyEntry(db, enriched, now);

      if (result.skipped) {
        // Already migrated on a previous run — ensure the KV tag is still set
        await tagKvAsMigrated(kvByKey, entry);
        results.skipped.push({ email: entry.email, domain: entry.domain, reason: result.reason });
      } else {
        // Freshly migrated — write migratedToWebapp tag back to KV
        await tagKvAsMigrated(kvByKey, entry);
        results.migrated.push({ email: entry.email, domain: result.domain, legacySource: enriched.legacySource });
      }
    } catch (err) {
      console.error(`[migrateLegacyUsers] ✗ ${entry.email}:`, err?.message);
      results.errors.push({ email: entry.email, domain: entry.domain, error: err?.message });
    }
  }

  // ── Phase 2: migrate users in LEGACY_DB who have no KV entry ──────────────
  if (legacyDb) {
    await migrateLegacyDbOnly(db, legacyDb, results, now);
  }

  return results;
}

/**
 * Phase 2: pull every active subscription from consentbit-licenses D1 that
 * was not already covered by Phase 1 (KV entries), and upsert into CONSENT_WEBAPP.
 * Idempotent — skips any subscriptionId already in CONSENT_WEBAPP.
 */
async function migrateLegacyDbOnly(db, legacyDb, results, now) {
  let rows;
  try {
    rows = await legacyDb
      .prepare(
        `SELECT s.id, s.user_email, s.subscription_id, s.customer_id,
                s.status, s.billing_period, s.cancel_at_period_end,
                si.site_domain,
                l.license_key, l.platform
         FROM subscriptions s
         LEFT JOIN sites si ON si.subscription_id = s.subscription_id
         LEFT JOIN licenses l ON l.subscription_id = s.subscription_id AND l.status = 'active'
         WHERE s.status != 'deleted'
         ORDER BY s.created_at ASC`
      )
      .all();
  } catch (err) {
    console.warn('[migrateLegacyDbOnly] query failed:', err?.message);
    return;
  }

  const seenSubs = new Set();
  for (const row of (rows?.results || [])) {
    const subId = row.subscription_id;
    const email = (row.user_email || '').toLowerCase().trim();
    if (!subId || !email) continue;
    if (seenSubs.has(subId)) continue;
    seenSubs.add(subId);

    try {
      const entry = {
        email,
        domain: normalizeDomainStr(row.site_domain || ''),
        subscriptionId: subId,
        customerId: row.customer_id || null,
        status: row.status || 'active',
        legacySource: row.platform || 'dashboard',
        interval: row.billing_period || 'monthly',
        cancelAtPeriodEnd: row.cancel_at_period_end ? 1 : 0,
        licenseKey: row.license_key || null,
        active: true,
      };

      const result = await upsertLegacyEntry(db, entry, now);
      if (result.skipped) {
        results.skipped.push({ email, domain: entry.domain, reason: result.reason });
      } else {
        results.migrated.push({ email, domain: result.domain, legacySource: entry.legacySource });
      }
    } catch (err) {
      console.error(`[migrateLegacyDbOnly] ✗ ${email}:`, err?.message);
      results.errors.push({ email, domain: row.site_url || '', error: err?.message });
    }
  }
}

/**
 * Upsert a BannerCustomization row in CONSENT_WEBAPP from a webapp-format configJson object.
 * Used by both Webflow and Framer banner config migrations.
 */
async function _upsertBannerCustomizationFromConfig(db, siteId, configJson, now) {
  const c = configJson.customization || {};
  const s = configJson.settings || {};
  const id = `banner-custom-${siteId}`;
  await db.prepare(`
    INSERT INTO BannerCustomization (
      id, siteId, position, backgroundColor, textColor, headingColor,
      acceptButtonBg, acceptButtonText, rejectButtonBg, rejectButtonText,
      customiseButtonBg, customiseButtonText, saveButtonBg, saveButtonText,
      backButtonBg, backButtonText, doNotSellButtonBg, doNotSellButtonText,
      privacyPolicyUrl, bannerBorderRadius, buttonBorderRadius,
      stopScroll, footerLink, animationEnabled, preferencePosition, centerAnimationDirection,
      language, autoDetectLanguage, translations, cookieExpirationDays,
      showBannerLogo, bannerLogoPosition, configJson, createdAt, updatedAt
    ) VALUES (
      ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,
      ?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31,?32,?33,?34,?35
    )
    ON CONFLICT(siteId) DO UPDATE SET
      configJson = ?33,
      backgroundColor = ?4, textColor = ?5, headingColor = ?6,
      acceptButtonBg = ?7, acceptButtonText = ?8,
      rejectButtonBg = ?9, rejectButtonText = ?10,
      privacyPolicyUrl = ?19,
      bannerBorderRadius = ?20, buttonBorderRadius = ?21,
      language = ?27, cookieExpirationDays = ?30,
      updatedAt = ?35
  `)
  .bind(
    id, siteId,
    c.bannerAlignment || 'bottom-left',
    c.colors?.bannerBg || '#ffffff',
    c.colors?.body || '#334155',
    c.colors?.title || '#0f172a',
    c.colors?.btnPrimaryBg || '#0284c7',
    c.colors?.btnPrimaryText || '#ffffff',
    c.colors?.btnSecondaryBg || '#ffffff',
    c.colors?.btnSecondaryText || '#334155',
    '#ffffff', '#334155', '#ffffff', '#334155',
    '#ffffff', '#334155', '#ffffff', '#334155',
    s.privacyUrl || null,
    String(c.radius?.container ?? '0.375rem'),
    String(c.radius?.button ?? '0.375rem'),
    0, 0, 1,
    'center', 'fade',
    s.language || 'en', 0, null,
    s.expires || 30,
    1, 'left',
    JSON.stringify(configJson),
    now, now
  )
  .run();
}

/**
 * Migrate Webflow banner customization from WEBFLOW_AUTHENTICATION KV
 * into CONSENT_WEBAPP.BannerCustomization only (skips BANNER_CONFIG_DB).
 */
export async function migrateBannerConfigs(bannerConfigDb, kvWebflowAuth, db = null, force = false) {
  if (!kvWebflowAuth || !db) return { migrated: 0, skipped: 0, errors: [], siteTagged: 0 };
  const results = { migrated: 0, skipped: 0, errors: [], siteTagged: 0 };
  const now = new Date().toISOString();

  let cursor;
  let done = false;
  const bannerKeys = [];
  while (!done) {
    const list = cursor
      ? await kvWebflowAuth.list({ prefix: 'Banner-Settings:', cursor })
      : await kvWebflowAuth.list({ prefix: 'Banner-Settings:' });
    for (const key of list.keys || []) bannerKeys.push(key.name);
    done = list.list_complete !== false;
    cursor = list.cursor;
  }

  for (const kvKey of bannerKeys) {
    const webflowSiteId = kvKey.replace('Banner-Settings:', '');
    try {
      const bannerRaw = await kvWebflowAuth.get(kvKey, { type: 'json' });
      const appData = bannerRaw?.appData || bannerRaw;
      if (!appData) { results.skipped++; continue; }

      const configJson = {
        customization: {
          bannerAlignment: appData.selected || 'center',
          bannerStyle:     'style1',
          font:            appData.Font || 'Inter',
          weight:          appData.weight || 'Regular',
          size:            12,
          textAlignment:   'left',
          colors: {
            bannerBg:         appData.bgColor || '#ffffff',
            bannerBg2:        appData.bgColors || appData.bgColor || '#ffffff',
            title:            appData.headColor || '#000000',
            body:             appData.paraColor || '#4C4A66',
            btnPrimaryBg:     appData.btnColor || '#000000',
            btnPrimaryText:   appData.primaryButtonText || '#FFFFFF',
            btnSecondaryBg:   appData.secondcolor || '#C9C9C9',
            btnSecondaryText: appData.secondbuttontext || '#000000',
          },
          radius: {
            container: appData.borderRadius || 4,
            button:    appData.buttonRadius || 3,
          },
          brandLogo:   { show: true },
          closeButton: { show: true },
          cookieIcon:  { show: false },
        },
        checkedCategories: [
          { name: 'Essentials',   checked: true },
          { name: 'Marketing',    checked: true },
          { name: 'Preferences',  checked: true },
          { name: 'Analytics',    checked: true },
        ],
        compliance: ['gdpr'],
        settings: {
          expires:           parseInt(appData.cookieExpiration || '30', 10),
          animation:         appData.animation || 'slide-up',
          easing:            appData.easing || 'ease',
          language:          appData.language || 'English',
          resetInteractions: false,
          showCloseButton:   true,
          showCookieIcon:    false,
          autoLoadCookies:   false,
          disableScroll:     false,
          customtoggle:      false,
          privacyUrl:        appData.privacyUrl || '',
          hideLogo:          false,
        },
      };

      // Find Site by platformSiteId (wfSiteId set during KV migration)
      const siteRow = await db.prepare('SELECT id FROM Site WHERE platformSiteId = ?1').bind(webflowSiteId).first();
      if (!siteRow?.id) { results.skipped++; continue; }

      // Ensure platform details, banner type (compliance), and legacy flag are set on Site
      const wfCompliance = Array.isArray(configJson.compliance) ? configJson.compliance : [];
      const wfBannerType = wfCompliance.length > 1 ? 'both' : (wfCompliance[0] || 'gdpr');
      await db.prepare(
        `UPDATE Site SET isLegacy=1, legacySource='webflow', platform='webflow',
         platformSiteId=COALESCE(platformSiteId,?1), complianceType=COALESCE(complianceType,?2), updatedAt=?3 WHERE id=?4`
      ).bind(webflowSiteId, wfBannerType, now, siteRow.id).run();
      results.siteTagged++;

      // Write to BannerCustomization — skip if existing webapp entry and not force
      const bcExists = await db.prepare('SELECT id FROM BannerCustomization WHERE siteId = ?1').bind(siteRow.id).first();
      if (bcExists && !force) {
        results.skipped++;
        continue;
      }

      await _upsertBannerCustomizationFromConfig(db, siteRow.id, configJson, now);
      results.migrated++;
    } catch (err) {
      console.error(`[migrateBannerConfigs] ✗ ${webflowSiteId}:`, err?.message);
      results.errors.push({ webflowSiteId, error: err?.message });
    }
  }

  return results;
}

/**
 * Migrate Framer banner configs from BANNER_KV_FRAMER
 * into CONSENT_WEBAPP.BannerCustomization only (skips BANNER_CONFIG_DB).
 */
export async function migrateFramerBannerConfigs(bannerConfigDb, kvBannerFramer, kvAuthFramer, db = null, force = false) {
  if (!kvBannerFramer || !db) return { migrated: 0, skipped: 0, errors: [], siteTagged: 0 };
  const results = { migrated: 0, skipped: 0, errors: [], siteTagged: 0 };
  const now = new Date().toISOString();

  let cursor;
  let done = false;
  const keys = [];
  while (!done) {
    const list = cursor ? await kvBannerFramer.list({ cursor }) : await kvBannerFramer.list();
    for (const key of list.keys || []) keys.push(key.name);
    done = list.list_complete !== false;
    cursor = list.cursor;
  }

  for (const framerSiteId of keys) {
    try {
      const configData = await kvBannerFramer.get(framerSiteId, { type: 'json' });
      if (!configData) { results.skipped++; continue; }

      // Domain comes from latestProduction inside the BANNER_KV_FRAMER entry itself
      const productionUrl = configData.latestProduction || '';
      const isPublished = productionUrl && productionUrl !== 'not published' && productionUrl.startsWith('http');
      if (!isPublished) {
        results.skipped++;
        continue;
      }

      const configJson = {
        customization: configData.customization,
        checkedCategories: configData.checkedCategories,
        compliance: configData.compliance,
        settings: configData.settings,
      };

      // Find Site by platformSiteId (framerSiteId set during KV migration)
      const siteRow = await db.prepare('SELECT id FROM Site WHERE platformSiteId = ?1').bind(framerSiteId).first();
      if (!siteRow?.id) { results.skipped++; continue; }

      // Ensure platform details, banner type (compliance), and legacy flag are set on Site
      const framerCompliance = Array.isArray(configJson.compliance) ? configJson.compliance : [];
      const framerBannerType = framerCompliance.length > 1 ? 'both' : (framerCompliance[0] || 'gdpr');
      await db.prepare(
        `UPDATE Site SET isLegacy=1, legacySource='framer', platform='framer',
         platformSiteId=COALESCE(platformSiteId,?1), complianceType=COALESCE(complianceType,?2), updatedAt=?3 WHERE id=?4`
      ).bind(framerSiteId, framerBannerType, now, siteRow.id).run();
      results.siteTagged++;

      // Write to BannerCustomization — skip if existing and not force
      const bcExists = await db.prepare('SELECT id FROM BannerCustomization WHERE siteId = ?1').bind(siteRow.id).first();
      if (bcExists && !force) {
        results.skipped++;
        continue;
      }

      await _upsertBannerCustomizationFromConfig(db, siteRow.id, configJson, now);
      results.migrated++;
    } catch (err) {
      console.error(`[migrateFramerBannerConfigs] ✗ ${framerSiteId}:`, err?.message);
      results.errors.push({ framerSiteId, error: err?.message });
    }
  }

  return results;
}

/**
 * Write migratedToWebapp + migratedAt back onto the original KV entry so the
 * old dashboard-server can see that this site has been moved.
 */
async function tagKvAsMigrated(kvByKey, entry) {
  const ref = kvByKey.get(entry.domain);
  if (!ref?.kv) return;
  try {
    // Read current value, merge tag, write back
    const current = await ref.kv.get(entry.domain, { type: 'json' });
    if (!current) return;
    if (current.migratedToWebapp) return; // already tagged
    await ref.kv.put(
      entry.domain,
      JSON.stringify({ ...current, migratedToWebapp: true, migratedAt: new Date().toISOString() }),
    );
  } catch (err) {
    console.warn(`[tagKvAsMigrated] Failed to tag "${entry.domain}":`, err?.message);
  }
}

export async function createEmailVerificationCode(
  db,
  { email, purpose, codeHash, name, ttlMinutes = 10, passwordHash = null } = {},
) {
  await ensureSchema(db);
  const id = crypto.randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();
  // Preferred insert: also parks the signup password hash. Falls through to the
  // long-standing statement below on any DB that has not picked up the column yet.
  try {
    await db
      .prepare(
        `INSERT INTO EmailVerificationCode (id, email, purpose, codeHash, name, passwordHash, attempts, consumedAt, expiresAt, createdAt)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, NULL, ?7, ?8)`,
      )
      .bind(id, email.trim().toLowerCase(), purpose, codeHash, name || null, passwordHash || null, expiresAt, now.toISOString())
      .run();
    return { id, expiresAt };
  } catch (e) {
    // Column missing — fall through.
  }
  await db
    .prepare(
      `INSERT INTO EmailVerificationCode (id, email, purpose, codeHash, name, attempts, consumedAt, expiresAt, createdAt)
       VALUES (?1, ?2, ?3, ?4, ?5, 0, NULL, ?6, ?7)`,
    )
    .bind(id, email.trim().toLowerCase(), purpose, codeHash, name || null, expiresAt, now.toISOString())
    .run();
  return { id, expiresAt };
}

export async function getLatestValidEmailVerificationCode(db, { email, purpose } = {}) {
  await ensureSchema(db);
  const row = await db
    .prepare(
      `SELECT *
       FROM EmailVerificationCode
       WHERE email = ?1 AND purpose = ?2
         AND consumedAt IS NULL
         -- julianday, not a text compare: expiresAt is ISO ('…T…Z') and datetime('now')
         -- is 'YYYY-MM-DD HH:MM:SS', so 'T' > ' ' kept every code alive until UTC midnight.
         AND julianday(expiresAt) > julianday('now')
       ORDER BY createdAt DESC
       LIMIT 1`,
    )
    .bind((email || '').trim().toLowerCase(), purpose)
    .first();
  return row || null;
}

export async function incrementEmailVerificationAttempts(db, id) {
  await ensureSchema(db);
  await db
    .prepare(`UPDATE EmailVerificationCode SET attempts = COALESCE(attempts, 0) + 1 WHERE id = ?1`)
    .bind(id)
    .run();
}

/**
 * Atomically use up one guess on a code: increments `attempts` only while it is below
 * `maxAttempts`, and reports whether this guess was allowed. Checking and incrementing
 * in one statement means parallel guesses can't all read "0 attempts" and slip past
 * the limit (the old read-then-increment could be raced).
 */
export async function claimEmailVerificationAttempt(db, id, maxAttempts) {
  const row = await db
    .prepare(
      `UPDATE EmailVerificationCode SET attempts = COALESCE(attempts, 0) + 1
       WHERE id = ?1 AND COALESCE(attempts, 0) < ?2
       RETURNING attempts`,
    )
    .bind(id, maxAttempts)
    .first();
  return !!row;
}

/** Codes issued to this email+purpose since `sinceIso` (per-email request cap). */
export async function countRecentEmailVerificationCodes(db, { email, purpose, sinceIso }) {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM EmailVerificationCode
       WHERE email = ?1 AND purpose = ?2 AND julianday(createdAt) > julianday(?3)`,
    )
    .bind((email || '').trim().toLowerCase(), purpose, sinceIso)
    .first();
  return Number(row?.n ?? 0);
}

export async function consumeEmailVerificationCode(db, id) {
  await ensureSchema(db);
  await db
    .prepare(`UPDATE EmailVerificationCode SET consumedAt = datetime('now') WHERE id = ?1`)
    .bind(id)
    .run();
}

// --- Promo helpers ---
export async function getPromoByCode(db, code, productType = 'pro_single') {
  if (!code || !code.trim()) {
    return null;
  }
  const normalized = code.trim().toLowerCase();
  const row = await db
    .prepare(
      `SELECT * FROM PromoCode WHERE LOWER(TRIM(code)) = ?1 AND productType = ?2 AND active = 1`
    )
    .bind(normalized, productType)
    .first();
  return row || null;
}

export async function isPromoValid(db, promo, interval) {
  if (!promo) return false;
  const now = new Date().toISOString();
  if (promo.validFrom && now < promo.validFrom) {
    return false;
  }
  if (promo.validUntil && now > promo.validUntil) {
    return false;
  }
  if (promo.maxRedemptions != null && (promo.redemptionCount || 0) >= promo.maxRedemptions) {
    return false;
  }
  return true;
}

export async function incrementPromoRedemption(db, promoId) {
  await db
    .prepare(
      `UPDATE PromoCode SET redemptionCount = COALESCE(redemptionCount, 0) + 1, updatedAt = ?1 WHERE id = ?2`
    )
    .bind(new Date().toISOString(), promoId)
    .run();
}

// --- Plan helpers ---
// Annual figures must match the live Stripe prices exactly — Stripe is what
// actually charges the card, and this seed overwrites the Plan rows on every
// ensureSchema() call, so a mismatch here silently re-corrupts the table.
// Stripe applies a flat 20% annual discount, rounded to the dollar:
//   Basic     $9  x12 = $108 -> $86    Essential $20 x12 = $240 -> $192
//   Growth    $56 x12 = $672 -> $538
// yearlyAmountCents is the derived "per month, billed annually" display value
// (total / 12, rounded to the cent) — the total is the authoritative number.
export async function ensureDefaultPlans(db) {
  const now = new Date().toISOString();
  const plans = [
    {
      id: 'free',
      name: 'Free plan',
      monthlyAmountCents: 0,
      yearlyAmountCents: 0,
      yearlyTotalCents: 0,
      domainsIncluded: 1,
      scansIncluded: 100,
      pageviewsIncluded: 7500,
      extraScansPriceCentsPerUnit: null,
      extraPageviewsPriceCentsPerUnit: null,
      trialDays: 0,
      hasIabTcf: 0,
    },
    {
      id: 'basic',
      name: 'Basic plan',
      monthlyAmountCents: 900,
      yearlyAmountCents: 717, // 8600 / 12
      yearlyTotalCents: 8600,
      domainsIncluded: 1,
      scansIncluded: 750,
      pageviewsIncluded: 100000,
      extraScansPriceCentsPerUnit: null,
      extraPageviewsPriceCentsPerUnit: null,
      trialDays: 14,
      hasIabTcf: 0,
    },
    {
      id: 'essential',
      name: 'Essential plan',
      monthlyAmountCents: 2000,
      yearlyAmountCents: 1600,
      yearlyTotalCents: 19200,
      domainsIncluded: 1,
      scansIncluded: 5000,
      pageviewsIncluded: 500000,
      extraScansPriceCentsPerUnit: 49, // $0.49 per 10k scans/pageviews step (stored as cents)
      extraPageviewsPriceCentsPerUnit: 49,
      trialDays: 14,
      hasIabTcf: 1,
    },
    {
      id: 'growth',
      name: 'Growth plan',
      monthlyAmountCents: 5600,
      yearlyAmountCents: 4483, // 53800 / 12
      yearlyTotalCents: 53800,
      domainsIncluded: 1,
      scansIncluded: 10000,
      pageviewsIncluded: 2000000,
      extraScansPriceCentsPerUnit: 49, // $0.49 per 100 scans step
      extraPageviewsPriceCentsPerUnit: 39, // $0.39 per 10k pageviews step
      trialDays: 14,
      hasIabTcf: 1,
    },
  ];

  for (const p of plans) {
    await db
      .prepare(
        `INSERT INTO Plan (id, name, monthlyAmountCents, yearlyAmountCents, yearlyTotalCents, domainsIncluded, scansIncluded, pageviewsIncluded, extraScansPriceCentsPerUnit, extraPageviewsPriceCentsPerUnit, trialDays, hasIabTcf, createdAt, updatedAt)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           monthlyAmountCents = excluded.monthlyAmountCents,
           yearlyAmountCents = excluded.yearlyAmountCents,
           yearlyTotalCents = excluded.yearlyTotalCents,
           domainsIncluded = excluded.domainsIncluded,
           scansIncluded = excluded.scansIncluded,
           pageviewsIncluded = excluded.pageviewsIncluded,
           extraScansPriceCentsPerUnit = excluded.extraScansPriceCentsPerUnit,
           extraPageviewsPriceCentsPerUnit = excluded.extraPageviewsPriceCentsPerUnit,
           trialDays = excluded.trialDays,
           hasIabTcf = excluded.hasIabTcf,
           updatedAt = excluded.updatedAt`
      )
      .bind(
        p.id,
        p.name,
        p.monthlyAmountCents,
        p.yearlyAmountCents,
        p.yearlyTotalCents,
        p.domainsIncluded,
        p.scansIncluded,
        p.pageviewsIncluded,
        p.extraScansPriceCentsPerUnit,
        p.extraPageviewsPriceCentsPerUnit,
        p.trialDays,
        p.hasIabTcf,
        now
      )
      .run();
  }
}

// --- Pageview helpers ---

/**
 * Bump one day inside a month->day->count JSON column: {"2026-08": {"11": 412}}.
 *
 * Deliberately a separate statement that runs AFTER the counter writes below, and is
 * always called with .catch(): the monthly counters feed billing, the limit gate and
 * the Stripe metered report, so nothing about the daily breakdown may change how they
 * behave or be able to fail them. If this statement errors the pageview is still
 * counted exactly as it was before daily tracking existed — only the chart loses a bar.
 * Callers guarantee the row exists before this runs.
 *
 * The increment happens inside SQLite rather than by reading the JSON into JS and
 * writing it back: this runs on every pageview, so a read-modify-write would let two
 * concurrent views on the same site read the same count and both write count+1,
 * silently losing traffic.
 *
 * Nested json_set because json_set will NOT create a missing intermediate object — it
 * returns the input unchanged instead, which would silently drop every day. The inner
 * call guarantees $."<month>" exists (preserving it when it already does), so rows
 * written before these columns shipped heal themselves on their next pageview and no
 * backfill pass is needed. That matters because ensureSchema runs on every request, so
 * a migration UPDATE there would rewrite the whole table continuously.
 *
 * References to `col` on the right-hand side read the row's pre-UPDATE value.
 */
function bumpDailyJson(db, col, id, yearMonth, day) {
  return db
    .prepare(
      `UPDATE PageviewUsage
          SET ${col} = json_set(
                json_set(
                  COALESCE(${col}, '{}'),
                  '$."' || ?2 || '"',
                  json(COALESCE(json_extract(${col}, '$."' || ?2 || '"'), '{}'))
                ),
                '$."' || ?2 || '"."' || ?3 || '"',
                COALESCE(json_extract(${col}, '$."' || ?2 || '"."' || ?3 || '"'), 0) + 1
              )
        WHERE id = ?1`
    )
    .bind(id, yearMonth, day)
    .run();
}

export async function incrementPageviewUsage(db, siteId, date = new Date()) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const yearMonth = `${year}-${month}`;
  const id = `pv_${siteId}_${yearMonth}`;
  const now = date.toISOString();

  await db
    .prepare(
      `INSERT OR IGNORE INTO PageviewUsage (id, siteId, yearMonth, pageviewCount, createdAt, updatedAt)
       VALUES (?1, ?2, ?3, 0, ?4, ?4)`
    )
    .bind(id, siteId, yearMonth, now)
    .run();

  await db
    .prepare(
      `UPDATE PageviewUsage
       SET pageviewCount = pageviewCount + 1,
           updatedAt = ?2
       WHERE id = ?1`
    )
    .bind(id, now)
    .run();

  // Additive only — see bumpDailyJson. The counter above is already committed.
  await bumpDailyJson(db, 'dailyCounts', id, yearMonth, String(date.getUTCDate()).padStart(2, '0'))
    .catch(() => null);

  const row = await db
    .prepare(
      `SELECT pageviewCount FROM PageviewUsage WHERE id = ?1`
    )
    .bind(id)
    .first();

  return {
    siteId,
    yearMonth,
    pageviewCount: row?.pageviewCount ?? 0,
  };
}

/**
 * Record a pageview that was REFUSED because the organization is over its monthly
 * quota. Deliberately a separate counter from pageviewCount: everything that bills
 * or gates reads pageviewCount, so this must not inflate it. Internal reporting only.
 *
 * Single upsert rather than the insert/update/select of incrementPageviewUsage —
 * this fires on every pageview for the rest of the month once an org is over, so it
 * stays one write, and nothing needs the resulting value back.
 */
export async function incrementBlockedPageviewUsage(db, siteId, date = new Date()) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const yearMonth = `${year}-${month}`;
  const id = `pv_${siteId}_${yearMonth}`;
  const now = date.toISOString();

  await db
    .prepare(
      `INSERT INTO PageviewUsage (id, siteId, yearMonth, pageviewCount, blockedPageviewCount, createdAt, updatedAt)
       VALUES (?1, ?2, ?3, 0, 1, ?4, ?4)
       ON CONFLICT(siteId, yearMonth) DO UPDATE SET
         blockedPageviewCount = blockedPageviewCount + 1,
         updatedAt = ?4`
    )
    .bind(id, siteId, yearMonth, now)
    .run();

  // Additive only — see bumpDailyJson. Kept per-day as well as in the running total
  // because a chart drawn from dailyCounts alone flatlines to zero the moment a site
  // hits its cap, so the busiest sites would look dead for the rest of the month.
  // Charting dailyCounts + dailyBlockedCounts shows real traffic, with the seam
  // between them marking the day the allowance ran out.
  await bumpDailyJson(db, 'dailyBlockedCounts', id, yearMonth, String(date.getUTCDate()).padStart(2, '0'))
    .catch(() => null);

  return { siteId, yearMonth };
}

/**
 * Total pageview count for an organization for a given month (default current month).
 * pageviewCount is the billable/quota figure (capped by the limit gate); blockedPageviewCount
 * is the over-quota traffic we refused to count. Real traffic = the two added together.
 */
export async function getPageviewUsageForOrganization(db, organizationId, date = new Date()) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const yearMonth = `${year}-${month}`;
  const sitesRes = await db.prepare('SELECT id FROM Site WHERE organizationId = ?1').bind(organizationId).all();
  const siteIds = (sitesRes.results || []).map((r) => r.id).filter(Boolean);
  if (siteIds.length === 0) {
    return { yearMonth, pageviewCount: 0, blockedPageviewCount: 0, totalPageviewCount: 0, siteCount: 0 };
  }
  const placeholders = siteIds.map(() => '?').join(',');
  const sumRes = await db
    .prepare(
      `SELECT COALESCE(SUM(pageviewCount), 0) AS total,
              COALESCE(SUM(blockedPageviewCount), 0) AS blocked
         FROM PageviewUsage WHERE siteId IN (${placeholders}) AND yearMonth = ?`
    )
    .bind(...siteIds, yearMonth)
    .first();
  const pageviewCount = Number(sumRes?.total ?? 0);
  const blockedPageviewCount = Number(sumRes?.blocked ?? 0);
  return {
    yearMonth,
    pageviewCount,
    blockedPageviewCount,
    totalPageviewCount: pageviewCount + blockedPageviewCount,
    siteCount: siteIds.length,
  };
}

/** Pageview count for a specific site for a given month (default current month). */
export async function getPageviewUsageForSite(db, siteId, date = new Date()) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const yearMonth = `${year}-${month}`;
  if (!siteId) return { yearMonth, pageviewCount: 0, blockedPageviewCount: 0, totalPageviewCount: 0 };
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(pageviewCount), 0) AS total,
              COALESCE(SUM(blockedPageviewCount), 0) AS blocked
         FROM PageviewUsage WHERE siteId = ?1 AND yearMonth = ?2`
    )
    .bind(siteId, yearMonth)
    .first();
  const pageviewCount = Number(row?.total ?? 0);
  const blockedPageviewCount = Number(row?.blocked ?? 0);
  return {
    yearMonth,
    pageviewCount,
    blockedPageviewCount,
    totalPageviewCount: pageviewCount + blockedPageviewCount,
  };
}

/** Get plan by id (free, basic, essential, growth). */
export async function getPlanById(db, planId) {
  if (!planId) return null;
  const row = await db.prepare('SELECT * FROM Plan WHERE id = ?1').bind(planId).first();
  return row || null;
}

// --- Subscription helpers ---
export async function saveSubscription(db, data) {
  let id = data.id;
  if (!id && data.stripeSubscriptionId) {
    const existing = await getSubscriptionByStripeId(db, data.stripeSubscriptionId);
    if (existing) id = existing.id;
  }
  if (!id) id = `sub_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const now = new Date().toISOString();
  const siteId = data.siteId ?? null;
  const licenseKeysJson = Array.isArray(data.licenseKeys) ? JSON.stringify(data.licenseKeys) : (data.licenseKeys || null);
  const quantityVal = data.quantity ?? null;
  const cancelledLicenseKeysJson = Array.isArray(data.cancelledLicenseKeys) ? JSON.stringify(data.cancelledLicenseKeys) : (data.cancelledLicenseKeys || null);

  const planId = data.planId || null;
  await db
    .prepare(
      `INSERT INTO Subscription (id, organizationId, siteId, stripeSubscriptionId, stripeCustomerId, stripePriceId, planType, planId, interval, status, currentPeriodStart, currentPeriodEnd, cancelAtPeriodEnd, promoCodeId, amountCents, licenseKey, licenseKeys, quantity, cancelledLicenseKeys, createdAt, updatedAt)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)
       ON CONFLICT(id) DO UPDATE SET
         siteId = ?3, stripeSubscriptionId = ?4, stripeCustomerId = ?5, stripePriceId = ?6, planType = ?7, planId = ?8, status = ?10,
         currentPeriodStart = ?11, currentPeriodEnd = ?12, cancelAtPeriodEnd = ?13, licenseKey = ?16, licenseKeys = ?17, quantity = ?18, cancelledLicenseKeys = ?19, updatedAt = ?21`
    )
    .bind(
      id,
      data.organizationId,
      siteId,
      data.stripeSubscriptionId || null,
      data.stripeCustomerId || null,
      data.stripePriceId || null,
      data.planType || 'single',
      planId,
      data.interval || 'monthly',
      data.status || 'active',
      data.currentPeriodStart || null,
      data.currentPeriodEnd || null,
      data.cancelAtPeriodEnd ? 1 : 0,
      data.promoCodeId || null,
      data.amountCents ?? null,
      data.licenseKey || null,
      licenseKeysJson,
      quantityVal,
      cancelledLicenseKeysJson,
      data.createdAt || now,
      now
    )
    .run();

  // Free fallback (services/freeFallback.js, 2026-11-05): a site that bought a tier plan
  // again is no longer "the free site" — drop its stamp so the rule is re-judged when
  // this plan ends. Separate guarded statement after the write above; never fails it.
  {
    const st = String(data.status || 'active').toLowerCase();
    const tier = String(planId || '').toLowerCase();
    if (siteId && (st === 'active' || st === 'trialing') && ['basic', 'essential', 'growth'].includes(tier)) {
      await clearFreeFallbackForSite(db, siteId).catch(() => null);
    }
  }
  return id;
}

export async function getSubscriptionByStripeId(db, stripeSubscriptionId) {
  const row = await db
    .prepare('SELECT * FROM Subscription WHERE stripeSubscriptionId = ?1')
    .bind(stripeSubscriptionId)
    .first();
  return row || null;
}

/** Get subscription by our internal id. */
export async function getSubscriptionById(db, id) {
  if (!id) return null;
  const row = await db
    .prepare('SELECT * FROM Subscription WHERE id = ?1')
    .bind(id)
    .first();
  return row || null;
}

export async function getSubscriptionByOrganization(db, organizationId) {
  if (!organizationId) return null;
  // Prefer active/trialing so a new purchase shows instead of an old canceled one
  const row = await db
    .prepare(
      `SELECT * FROM Subscription WHERE organizationId = ?1 AND (status = 'active' OR status = 'trialing') ORDER BY updatedAt DESC LIMIT 1`
    )
    .bind(organizationId)
    .first();
  if (row) return row;
  // Fallback: any subscription for org (e.g. canceled but still show history)
  const fallback = await db
    .prepare('SELECT * FROM Subscription WHERE organizationId = ?1 ORDER BY updatedAt DESC LIMIT 1')
    .bind(organizationId)
    .first();
  return fallback || null;
}

/**
 * Map Stripe recurring price id → tier (matches wrangler STRIPE_PRICE_* tier vars).
 * Used when Subscription.planId was not stored but stripePriceId is present.
 */
export function inferTierPlanIdFromStripePriceId(env, priceId) {
  if (!env || !priceId) return null;
  const id = String(priceId).trim();
  const eq = (k) => {
    const v = env[k];
    return v != null && String(v).trim() === id;
  };
  if (eq('STRIPE_PRICE_BASIC_MONTHLY') || eq('STRIPE_PRICE_BASIC_YEARLY')) return 'basic';
  if (eq('STRIPE_PRICE_ESSENTIAL_MONTHLY') || eq('STRIPE_PRICE_ESSENTIAL_YEARLY')) return 'essential';
  if (eq('STRIPE_PRICE_GROWTH_MONTHLY') || eq('STRIPE_PRICE_GROWTH_YEARLY')) return 'growth';
  return null;
}

/** Effective plan for an org: from active subscription or 'free'. Pass `env` so tier can be inferred from stripePriceId. */
export async function getEffectivePlanForOrganization(db, organizationId, env = null) {
  const sub = await getSubscriptionByOrganization(db, organizationId);
  let planId = sub ? (sub.planId ?? sub.planid ?? null) : null;
  if (planId) planId = String(planId).toLowerCase();
  if ((!planId || !['basic', 'essential', 'growth'].includes(planId)) && env && sub) {
    const pid = sub.stripePriceId ?? sub.stripepriceid ?? null;
    const inferred = inferTierPlanIdFromStripePriceId(env, pid);
    if (inferred) planId = inferred;
  }
  const effectivePlanId = planId && ['basic', 'essential', 'growth'].includes(planId) ? planId : 'free';
  const plan = await getPlanById(db, effectivePlanId);
  return { planId: effectivePlanId, plan, subscription: sub };
}

/** Scan count for an organization in a given month (default current). */
/** Increment scan counter for a site in the current month. Call after every successful scan. */
export async function incrementScanUsage(db, siteId, date = new Date()) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const yearMonth = `${year}-${month}`;
  const id = `${siteId}:${yearMonth}`;
  const now = new Date().toISOString();

  await db
    .prepare(`INSERT OR IGNORE INTO ScanUsage (id, siteId, yearMonth, scanCount, createdAt, updatedAt) VALUES (?1, ?2, ?3, 0, ?4, ?4)`)
    .bind(id, siteId, yearMonth, now)
    .run();

  await db
    .prepare(`UPDATE ScanUsage SET scanCount = scanCount + 1, updatedAt = ?2 WHERE id = ?1`)
    .bind(id, now)
    .run();

  const row = await db.prepare(`SELECT scanCount FROM ScanUsage WHERE id = ?1`).bind(id).first();
  return { yearMonth, scanCount: Number(row?.scanCount ?? 0) };
}

/** Total scan count for an organization for the current month — reads from ScanUsage counter table. */
export async function getScanUsageForOrganization(db, organizationId, date = new Date()) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const yearMonth = `${year}-${month}`;
  const sitesRes = await db.prepare('SELECT id FROM Site WHERE organizationId = ?1').bind(organizationId).all();
  const siteIds = (sitesRes.results || []).map((r) => r.id).filter(Boolean);
  if (siteIds.length === 0) return { yearMonth, scanCount: 0 };
  const placeholders = siteIds.map(() => '?').join(',');
  const sumRes = await db
    .prepare(`SELECT COALESCE(SUM(scanCount), 0) AS total FROM ScanUsage WHERE siteId IN (${placeholders}) AND yearMonth = ?`)
    .bind(...siteIds, yearMonth)
    .first();
  return { yearMonth, scanCount: Number(sumRes?.total ?? 0) };
}

/** Scan count for a specific site in the current month — reads from ScanUsage counter table. */
export async function getScanUsageForSite(db, siteId, date = new Date()) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const yearMonth = `${year}-${month}`;
  if (!siteId) return { yearMonth, scanCount: 0 };
  const row = await db
    .prepare(`SELECT COALESCE(SUM(scanCount), 0) AS total FROM ScanUsage WHERE siteId = ?1 AND yearMonth = ?2`)
    .bind(siteId, yearMonth)
    .first();
  return { yearMonth, scanCount: Number(row?.total ?? 0) };
}

/** Returns the email of the owner user for an organization. */
export async function getOrgOwnerEmail(db, organizationId) {
  if (!organizationId) return null;
  const row = await db
    .prepare(
      `SELECT u.email, u.name
       FROM Organization o
       JOIN User u ON u.id = o.ownerUserId
       WHERE o.id = ?1`
    )
    .bind(organizationId)
    .first();
  return row ? { email: row.email, name: row.name } : null;
}

/** Records that a scan-limit notification was sent for a site this month. */
export async function markScanLimitNotified(db, siteId, yearMonth) {
  await db
    .prepare(`UPDATE Site SET scanLimitNotifiedMonth = ?1 WHERE id = ?2`)
    .bind(yearMonth, siteId)
    .run();
}

/** Number of sites for an organization. */
export async function getSitesCountByOrganization(db, organizationId) {
  const row = await db
    .prepare('SELECT COUNT(*) AS cnt FROM Site WHERE organizationId = ?1')
    .bind(organizationId)
    .first();
  return Number(row?.cnt ?? 0);
}

/** All subscriptions for an organization (for licenses tab). */
export async function getSubscriptionsByOrganization(db, organizationId) {
  const { results } = await db
    .prepare('SELECT * FROM Subscription WHERE organizationId = ?1 ORDER BY createdAt DESC')
    .bind(organizationId)
    .all();
  return results || [];
}

/** Active subscriptions that have a Stripe subscription ID (for metered usage reporting). */
export async function getActiveSubscriptionsForMeteredReporting(db) {
  const { results } = await db
    .prepare(
      `SELECT id, organizationId, stripeSubscriptionId
       FROM Subscription
       WHERE (status = 'active' OR status = 'trialing')
         AND stripeSubscriptionId IS NOT NULL AND stripeSubscriptionId != ''`
    )
    .all();
  return results || [];
}

/** Activate a license key by linking it to a site. For single/bulk also updates Subscription.siteId. */
export async function activateLicense(db, { licenseKey, siteId, organizationId, subscriptionId }) {
  if (!licenseKey || !siteId || !organizationId) return null;
  try {
    await db
      .prepare(
        `INSERT INTO LicenseActivation (licenseKey, siteId, organizationId, subscriptionId) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(licenseKey) DO UPDATE SET siteId = ?2, organizationId = ?3, subscriptionId = ?4`
      )
      .bind(licenseKey, siteId, organizationId, subscriptionId || null)
      .run();
    // For single/bulk: Subscription has licenseKey column - update siteId
    await db
      .prepare('UPDATE Subscription SET siteId = ?1, updatedAt = ?2 WHERE licenseKey = ?3 AND organizationId = ?4')
      .bind(siteId, new Date().toISOString(), licenseKey, organizationId)
      .run();
    return licenseKey;
  } catch (e) {
    console.error('[activateLicense]', e);
    return null;
  }
}

/** Get activation for a license key. */
export async function getLicenseActivation(db, licenseKey) {
  if (!licenseKey) return null;
  const row = await db
    .prepare('SELECT * FROM LicenseActivation WHERE licenseKey = ?1')
    .bind(licenseKey)
    .first();
  return row || null;
}

/** Get all activations for an organization (licenseKey -> siteId map). */
export async function getLicenseActivationsByOrganization(db, organizationId) {
  const { results } = await db
    .prepare('SELECT licenseKey, siteId FROM LicenseActivation WHERE organizationId = ?1')
    .bind(organizationId)
    .all();
  const map = {};
  for (const r of results || []) {
    const key = r.licenseKey ?? r.licensekey;
    const sid = r.siteId ?? r.siteid;
    if (key) map[key] = sid;
  }
  return map;
}

/** Active subscription for a specific site (single plan = one subscription per site). */
export async function getSubscriptionBySiteId(db, siteId) {
  if (!siteId) return null;
  const row = await db
    .prepare(
      `SELECT * FROM Subscription WHERE siteId = ?1 AND status IN ('active', 'trialing') ORDER BY updatedAt DESC LIMIT 1`
    )
    .bind(siteId)
    .first();
  return row || null;
}

/** Returns true if this site has already used its free trial. */
export async function getSiteTrialUsed(db, siteId) {
  if (!siteId) return false;
  const row = await db.prepare('SELECT trialUsed FROM Site WHERE id = ?1').bind(siteId).first();
  return row ? Number(row.trialUsed ?? row.trialused ?? 0) === 1 : false;
}

/**
 * True when a site is not eligible for a free trial.
 *
 * `getSiteTrialUsed` reads only the `Site.trialUsed` flag, which is set by `markTrialUsed`
 * when a trial starts in the current system. It is unset on migrated and older sites, so a
 * returning customer — including one whose subscription Stripe cancelled after failed
 * payments — can be granted a second 14-day trial on renewal.
 *
 * This treats **any subscription history** for the site as having used the trial, in
 * addition to the flag. A site that has ever had a subscription is a returning site.
 *
 * Accepts `siteId`, `domain`, or both. `domain` exists for the custom checkout, which grants
 * the trial before the Site row is resolved and only knows the domain at that point.
 * A brand-new domain has no Site row and no subscriptions, so it stays trial-eligible.
 *
 * Per site, not per customer: a customer adding a genuinely new site still gets a trial
 * for it, matching how `trialUsed` has always been scoped.
 */
export async function isSiteTrialIneligible(db, { siteId = null, domain = null } = {}, env = null) {
  // Decision 2026-09-18: returning sites (cancelled / deleted / any earlier subscription)
  // GET the 14-day trial again. The restriction below (item A, shipped 2026-09-17) is kept
  // but OFF unless TRIAL_RESTRICT_RETURNING_SITES = "on" in wrangler.toml [vars].
  // Known trade-off, accepted: without it a customer can cancel and re-subscribe on the same
  // domain to get a fresh trial each time. Callers that pass no env get the default (allow).
  if (String(env?.TRIAL_RESTRICT_RETURNING_SITES || '').trim().toLowerCase() !== 'on') return false;

  let resolvedSiteId = siteId || null;

  if (!resolvedSiteId && domain) {
    const canonical = normalizeDomain(domain);
    if (canonical) {
      const site = await db.prepare('SELECT id FROM Site WHERE domain = ?1').bind(canonical).first();
      resolvedSiteId = site?.id ?? null;
    }
  }

  if (!resolvedSiteId) return false; // unknown site → new → eligible

  if (await getSiteTrialUsed(db, resolvedSiteId)) return true;

  const prior = await db
    .prepare('SELECT 1 FROM Subscription WHERE siteId = ?1 LIMIT 1')
    .bind(resolvedSiteId)
    .first();
  return Boolean(prior);
}

/** Mark a site's free trial as used (called when first trialing subscription is created). */
export async function markTrialUsed(db, siteId) {
  if (!siteId) return;
  await db.prepare('UPDATE Site SET trialUsed = 1, updatedAt = ?1 WHERE id = ?2')
    .bind(new Date().toISOString(), siteId)
    .run();
}

/** Batch version — fetches subscriptions for multiple sites in a single D1 query.
 *  Returns a map of siteId -> subscription row (most recent active/trialing per site). */
export async function getSubscriptionsBySiteIds(db, siteIds) {
  if (!siteIds || siteIds.length === 0) return {};
  const placeholders = siteIds.map((_, i) => `?${i + 1}`).join(', ');
  // Also fetch 'canceled' rows: a canceled subscription still grants the plan until its
  // paid period (currentPeriodEnd) ends. The currentPeriodEnd check is done in JS below —
  // not in SQL — to avoid comparing ISO currentPeriodEnd against sqlite datetime('now').
  const { results } = await db
    .prepare(
      `SELECT * FROM Subscription WHERE siteId IN (${placeholders}) AND status IN ('active', 'trialing', 'canceled') ORDER BY updatedAt DESC`
    )
    .bind(...siteIds)
    .all();
  const rows = results || [];
  const now = Date.now();
  const map = {};
  // Pass 1 — active/trialing wins, first row per siteId (unchanged behavior).
  for (const row of rows) {
    const sid = String(row.siteId ?? row.siteid ?? '');
    if (!sid || map[sid]) continue;
    const status = String(row.status ?? '').toLowerCase();
    if (status === 'active' || status === 'trialing') map[sid] = row;
  }
  // Pass 2 — for sites with no active/trialing sub, accept a canceled sub that is
  // still within its paid period (currentPeriodEnd in the future). Expired ones skipped.
  for (const row of rows) {
    const sid = String(row.siteId ?? row.siteid ?? '');
    if (!sid || map[sid]) continue;
    if (String(row.status ?? '').toLowerCase() !== 'canceled') continue;
    const periodEndRaw = row.currentPeriodEnd ?? row.currentperiodend ?? null;
    const periodEnd = periodEndRaw ? Date.parse(periodEndRaw) : NaN;
    if (Number.isFinite(periodEnd) && periodEnd > now) map[sid] = row;
  }
  return map;
}

/**
 * The most recent subscription per site, WHATEVER its status.
 *
 * Companion to getSubscriptionsBySiteIds, which answers a different question: that one
 * returns the subscription a site is currently ENTITLED to, so it deliberately drops a
 * cancelled row once its paid period has passed. Correct for entitlement, wrong for
 * display — a site whose plan ended becomes indistinguishable from one that never had a
 * plan, and every screen then falls back to org-level data: the domains table reads
 * "Active", the plan pill reads "Free", and the billing card shows a SIBLING site's
 * subscription (with its Resume button) because billing.js falls through to
 * getSubscriptionByOrganization.
 *
 * So entitlement and history are fetched separately. This is history: it never decides
 * access, and callers must keep taking planId from the entitlement map, or a dead
 * subscription would read as a live plan.
 *
 * Statuses are NOT filtered at all — 'deleted' and 'unpaid' matter here for the same
 * reason 'canceled' does.
 */
export async function getLatestSubscriptionsBySiteIds(db, siteIds) {
  if (!siteIds || siteIds.length === 0) return {};
  const placeholders = siteIds.map((_, i) => `?${i + 1}`).join(', ');
  // A live row ALWAYS outranks a dead one, however recently the dead one was touched.
  // Ordering by updatedAt alone was wrong: a site that cancelled and then re-subscribed
  // holds both rows, and any later write to the old cancelled row (a webhook replay, a
  // reconcile, the endedAt backfill) would make the dashboard report a PAYING site as
  // ended. Same ordering as the ended-plan guard in handlers/bannerCustomization.js.
  const { results } = await db
    .prepare(
      `SELECT * FROM Subscription WHERE siteId IN (${placeholders})
         ORDER BY CASE WHEN LOWER(status) IN ('active','trialing') THEN 0 ELSE 1 END,
                  datetime(COALESCE(updatedAt, createdAt)) DESC`,
    )
    .bind(...siteIds)
    .all();
  const map = {};
  for (const row of results || []) {
    const sid = String(row.siteId ?? row.siteid ?? '');
    if (!sid || map[sid]) continue; // ordered live-first, then newest → first seen wins
    map[sid] = row;
  }
  return map;
}

// --- License key generation ---

/** Temporary placeholder keys for bulk checkout (e.g. L1, L2, L3). Used in payment intent metadata until real keys are created on payment success. */
export function generateTempLicenseKeys(quantity) {
  return Array.from({ length: quantity }, (_, i) => `L${i + 1}`);
}

export function generateLicenseKey() {
  const segment = () => Array.from(crypto.getRandomValues(new Uint8Array(4)))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
  return `CB-${segment()}-${segment()}-${segment()}`;
}

const LICENSE_KEY_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeUniqueLicenseKeySegment() {
  return Array.from({ length: 4 })
    .map(() => LICENSE_KEY_CHARS[Math.floor(Math.random() * LICENSE_KEY_CHARS.length)])
    .join('');
}

function makeUniqueLicenseKeyValue() {
  return (
    'KEY-' +
    Array.from({ length: 4 })
      .map(() => makeUniqueLicenseKeySegment())
      .join('-')
  );
}

/** Generate a license key that does not exist in Subscription or SubscriptionQueue. */
export async function generateUniqueLicenseKey(db) {
  if (!db) {
    const key = makeUniqueLicenseKeyValue();
    console.warn(`[generateUniqueLicenseKey] DB not available - returning key without uniqueness check: ${key.substring(0, 10)}...`);
    return key;
  }

  for (let i = 0; i < 50; i++) {
    try {
      const key = makeUniqueLicenseKeyValue();

      const inSubscription = await db.prepare('SELECT 1 FROM Subscription WHERE licenseKey = ?1 LIMIT 1').bind(key).first();
      if (inSubscription) continue;

      const inLicenseKeys = await db.prepare('SELECT 1 FROM Subscription WHERE licenseKeys IS NOT NULL AND licenseKeys LIKE ?1 LIMIT 1').bind(`%"${key}"%`).first();
      if (inLicenseKeys) continue;

      const inQueue = await db.prepare('SELECT 1 FROM SubscriptionQueue WHERE licenseKey = ?1 LIMIT 1').bind(key).first();
      if (inQueue) continue;

      return key;
    } catch (e) {
      console.error(`[generateUniqueLicenseKey] Database error (attempt ${i + 1}):`, e.message);
      if (e.message && e.message.includes('no such table')) {
        const key = makeUniqueLicenseKeyValue();
        console.warn(`[generateUniqueLicenseKey] Table not found - returning key without check: ${key.substring(0, 10)}...`);
        return key;
      }
      if (i === 49) throw new Error(`Failed to generate unique license key after 50 attempts. Last error: ${e.message}`);
    }
  }

  throw new Error('Failed to generate unique license key after 50 attempts (all keys were duplicates)');
}

/** Generate multiple unique license keys. */
export async function generateLicenseKeys(quantity, db) {
  const keys = [];
  for (let i = 0; i < quantity; i++) {
    const key = await generateUniqueLicenseKey(db);
    keys.push(key);
  }
  return keys;
}

// --- ProcessedPaymentIntent (idempotency for payment_intent.succeeded) ---
export async function markPaymentIntentProcessed(db, paymentIntentId) {
  try {
    await db.prepare('INSERT INTO ProcessedPaymentIntent (paymentIntentId) VALUES (?1)').bind(paymentIntentId).run();
    return true;
  } catch (e) {
    if (e.message && (e.message.includes('UNIQUE') || e.message.includes('SQLITE_CONSTRAINT'))) return false;
    throw e;
  }
}

// --- SubscriptionQueue helpers ---
export async function enqueueBulkLicenseJobs(db, { organizationId, stripeCustomerId, quantity, recurringPriceId, interval, trialEnd }) {
  const now = new Date().toISOString();
  const keys = await generateLicenseKeys(quantity, db);
  for (let i = 0; i < quantity; i++) {
    const id = `q_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 9)}`;
    await db
      .prepare(
        `INSERT INTO SubscriptionQueue (id, organizationId, stripeCustomerId, licenseKey, recurringPriceId, interval, trialEnd, status, createdAt, updatedAt)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?8)`
      )
      .bind(id, organizationId, stripeCustomerId, keys[i], recurringPriceId, interval, trialEnd, now)
      .run();
  }
}

export async function getPendingSubscriptionQueue(db, limit = 20) {
  const { results } = await db
    .prepare('SELECT * FROM SubscriptionQueue WHERE status = ?1 ORDER BY createdAt ASC LIMIT ?2')
    .bind('pending', limit)
    .all();
  return results || [];
}

export async function deleteSubscriptionQueueRow(db, id) {
  await db.prepare('DELETE FROM SubscriptionQueue WHERE id = ?1').bind(id).run();
}

export async function markSubscriptionQueueFailed(db, id, errorMessage) {
  const now = new Date().toISOString();
  await db
    .prepare('UPDATE SubscriptionQueue SET status = ?1, errorMessage = ?2, updatedAt = ?3 WHERE id = ?4')
    .bind('failed', errorMessage || null, now, id)
    .run();
}

// --- Dunning email helpers ---

/**
 * Atomically claim the right to send one dunning email for (invoice, tier).
 * INSERT OR IGNORE means only the first caller sees changes > 0 — concurrent
 * webhook re-deliveries of the same event all lose the race and send nothing.
 *
 * @returns {Promise<boolean>} true if this caller should send the email
 */
export async function claimPaymentFailureEmail(db, { invoiceId, reminderNumber, recipientEmail, recipientName }) {
  if (!invoiceId) return true; // nothing to key on — fall back to sending
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO SentPaymentFailureEmail (invoiceId, reminderNumber, recipientEmail, recipientName, createdAt)
       VALUES (?1, ?2, ?3, ?4, ?5)`
    )
    .bind(invoiceId, reminderNumber, recipientEmail || null, recipientName || null, new Date().toISOString())
    .run();
  return Number(res?.meta?.changes ?? 0) > 0;
}

/**
 * Invoices whose reminder-2 email went out before `cutoffIso` and that have not
 * had a reminder 3 claimed yet. Drives the delayed final notice from the cron.
 * cutoffIso must be an ISO string — createdAt is stored as ISO, and SQLite's
 * datetime() renders a space-separated form that would not compare correctly.
 */
export async function getPendingFinalPaymentReminders(db, cutoffIso, limit = 20) {
  const { results } = await db
    .prepare(
      `SELECT s2.invoiceId AS invoiceId, s2.recipientEmail AS recipientEmail, s2.recipientName AS recipientName
         FROM SentPaymentFailureEmail s2
         LEFT JOIN SentPaymentFailureEmail s3
           ON s3.invoiceId = s2.invoiceId AND s3.reminderNumber = 3
        WHERE s2.reminderNumber = 2
          AND s3.invoiceId IS NULL
          AND s2.recipientEmail IS NOT NULL
          AND s2.createdAt <= ?1
        ORDER BY s2.createdAt
        LIMIT ?2`
    )
    .bind(cutoffIso, limit)
    .all();
  return results || [];
}

// --- PaymentEvent helpers ---
export async function savePaymentEvent(db, data) {
  const id = data.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  await db
    .prepare(
      `INSERT INTO PaymentEvent (id, subscriptionId, organizationId, eventType, stripeEventId, stripeInvoiceId, amountCents, attemptCount, nextRetryAt, failureReason, rawPayload, createdAt)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`
    )
    .bind(
      id,
      data.subscriptionId || null,
      data.organizationId || null,
      data.eventType,
      data.stripeEventId || null,
      data.stripeInvoiceId || null,
      data.amountCents ?? null,
      data.attemptCount ?? null,
      data.nextRetryAt || null,
      data.failureReason || null,
      data.rawPayload ? JSON.stringify(data.rawPayload) : null,
      data.createdAt || new Date().toISOString()
    )
    .run();
  return id;
}

// --- Site helpers ---

export async function getSiteByCdnId(db, cdnScriptId) {
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT * FROM Site WHERE cdnScriptId = ?1')
    .bind(cdnScriptId)
    .first();
  return row || null;
}

export async function getSiteById(db, siteId) {
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT * FROM Site WHERE id = ?1')
    .bind(siteId)
    .first();
  return row || null;
}

/**
 * Record the custom domain a site was found to be serving on.
 *
 * Only ever called after services/domainResolver.js has confirmed the host
 * against the platform's own records — an incoming request alone never gets
 * here, because a copied embed produces an identical one.
 *
 * The UPDATE is guarded on customDomain still being empty, so concurrent
 * requests racing on the same site cannot fight over the value and an existing
 * one is never silently rewritten. Pass `overwrite` for the admin sweep, which
 * is re-reading the platform's authoritative list.
 *
 * Returns true when a row was actually written.
 */
export async function setSiteCustomDomain(db, siteId, host, options = {}) {
  if (!siteId || !host) return false;
  const source = options.source || 'detected';
  const additional = Array.isArray(options.additionalDomains) && options.additionalDomains.length
    ? JSON.stringify([...new Set(options.additionalDomains.filter(Boolean))])
    : null;

  const guard = options.overwrite === true
    ? ''
    : `AND (customDomain IS NULL OR TRIM(customDomain) = '')`;

  const res = await db
    .prepare(
      `UPDATE Site
          SET customDomain = ?2,
              customDomainSource = ?3,
              customDomainDetectedAt = datetime('now'),
              additionalDomains = COALESCE(?4, additionalDomains),
              updatedAt = datetime('now')
        WHERE id = ?1 ${guard}`
    )
    .bind(siteId, host, source, additional)
    .run();

  return (res?.meta?.changes ?? 0) > 0;
}

/**
 * Add a host to a site's languageDomains (a translated copy of the site).
 *
 * Only called after services/domainResolver.js detectTranslatedCopy confirmed
 * the host's page is a translation of this site, and the script server confirmed
 * the plan covers it. Read-modify-write: concurrent first visits from the same
 * host write the same array, so the race is harmless.
 *
 * Returns true when a row was actually written.
 */
export async function addSiteLanguageDomain(db, siteId, host) {
  if (!siteId || !host) return false;
  // The script path does not run ensureSchema, so make sure the column exists.
  // Runs once per newly detected host, not per request.
  try {
    await db.prepare(`ALTER TABLE Site ADD COLUMN languageDomains TEXT`).run();
  } catch (_) {}
  const row = await db
    .prepare('SELECT languageDomains FROM Site WHERE id = ?1')
    .bind(siteId)
    .first();
  let list = [];
  try {
    const parsed = JSON.parse(row?.languageDomains ?? row?.languagedomains ?? '[]');
    if (Array.isArray(parsed)) list = parsed;
  } catch (_) {}
  if (list.includes(host)) return false;
  list.push(host);
  const res = await db
    .prepare(`UPDATE Site SET languageDomains = ?2, updatedAt = datetime('now') WHERE id = ?1`)
    .bind(siteId, JSON.stringify(list))
    .run();
  return (res?.meta?.changes ?? 0) > 0;
}

/**
 * Record the builder's staging URL for a site (foo.webflow.io).
 *
 * Sites registered under their custom domain never had this filled in, and sites
 * registered under staging have it only in `domain`. Both cases need it here so
 * the two hosts can be told apart and both stay authorized. Same empty-guard as
 * setSiteCustomDomain — an existing value is never rewritten unless asked.
 */
export async function setSiteStagingUrl(db, siteId, host, options = {}) {
  if (!siteId || !host) return false;
  const guard = options.overwrite === true
    ? ''
    : `AND (stagingUrl IS NULL OR TRIM(stagingUrl) = '')`;

  const res = await db
    .prepare(
      `UPDATE Site
          SET stagingUrl = ?2, updatedAt = datetime('now')
        WHERE id = ?1 ${guard}`
    )
    .bind(siteId, host)
    .run();

  return (res?.meta?.changes ?? 0) > 0;
}

export async function getSiteByDomain(db, domain) {
  const row = await db
    .prepare('SELECT * FROM Site WHERE domain = ?1')
    .bind((domain || '').toLowerCase())
    .first();
  return row || null;
}

export async function listSites(db, { organizationId } = {}) {
  await ensureSchema(db);

  if (organizationId) {
    const { results } = await db
      .prepare(
        'SELECT * FROM Site WHERE organizationId = ?1 ORDER BY createdAt DESC',
      )
      .bind(organizationId)
      .all();
    return results || [];
  }

  const { results } = await db
    .prepare('SELECT * FROM Site ORDER BY createdAt DESC')
    .all();
  return results || [];
}

/**
 * Public Worker/CDN origin for embed `<script src>`. Prefer env so stored URLs do not depend
 * on whichever host hit the API (Next proxy vs worker vs localhost).
 */
export function canonicalEmbedOrigin(request, env) {
  const fromEnv = String(env?.CDN_BASE_URL || env?.API_BASE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  if (fromEnv) return fromEnv;
  try {
    return new URL(request.url).origin;
  } catch (e) {
    return '';
  }
}

/**
 * Canonical install snippet URL, frozen at site creation (same string forever for that site).
 */
export function buildEmbedScriptUrl(origin, cdnScriptId) {
  const o = String(origin || '')
    .trim()
    .replace(/\/+$/, '');
  const id = String(cdnScriptId || '').trim();
  if (!o || !id) return null;
  return `${o}/consentbit/${id}/script.js`;
}

/**
 * Canonicalize a user-provided domain / websiteUrl into a stable unique key.
 * - strips protocol and path
 * - strips leading www.
 * - lowercases
 */
export function normalizeDomain(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  let host = raw;
  try {
    // If user entered a bare domain, URL() throws; prepend scheme.
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    host = u.hostname || raw;
  } catch {
    host = raw;
  }
  host = host.replace(/^www\./i, '').toLowerCase();
  // drop any trailing dot
  host = host.replace(/\.+$/, '');
  return host;
}

// createSite: upsert by organizationId + domain
// IMPORTANT: cdnScriptId is permanent and never regenerated for existing sites
// This ensures the installation script code remains stable for each site
export async function createSite(
  db,
  { organizationId, name, domain, origin, bannerType, regionMode, preserveBannerSettings = false, planId = null },
) {
  await ensureSchema(db);

  const canonicalDomain = normalizeDomain(domain);
  if (!canonicalDomain) {
    const e = new Error('domain is required');
    e.code = 'DOMAIN_REQUIRED';
    throw e;
  }

  // Domain is globally UNIQUE — check by domain first.
  const existing = await db
    .prepare('SELECT * FROM Site WHERE domain = ?1')
    .bind(canonicalDomain)
    .first();

  const now = new Date().toISOString();

  if (existing) {
    // If another org already owns this domain, surface a clear error.
    if (
      organizationId &&
      existing.organizationId &&
      String(existing.organizationId) !== String(organizationId)
    ) {
      // If the existing owner still has an active/trialing subscription, the domain is not claimable.
      let ownerSub = null;
      try {
        ownerSub = await getSubscriptionByOrganization(db, existing.organizationId);
      } catch {
        ownerSub = null;
      }
      const ownerStatus = ownerSub ? String(ownerSub.status || '').toLowerCase() : '';
      const ownerActive = ownerStatus === 'active' || ownerStatus === 'trialing';
      if (ownerActive) {
        const e = new Error('Domain already exists');
        e.code = 'DOMAIN_EXISTS';
        e.status = 409;
        e.details = { code: 'DOMAIN_IN_USE_ACTIVE' };
        throw e;
      }

      // Transfer ownership to this org — preserve cdnScriptId and apiKey so the already-injected
      // script URL stays valid (regenerating would break live Webflow sites).
      const now = new Date().toISOString();
      const keptCdnScriptId = existing.cdnScriptId;
      const keptApiKey = existing.apiKey;
      const backfillEmbedUrl = existing.embedScriptUrl || buildEmbedScriptUrl(origin, keptCdnScriptId);
      await db
        .prepare(
          `UPDATE Site
           SET organizationId = ?1,
               name = ?2,
               banner_type = ?3,
               region_mode = ?4,
               updatedAt = ?5,
               embedScriptUrl = COALESCE(embedScriptUrl, ?6)
           WHERE id = ?7`,
        )
        .bind(
          organizationId,
          name,
          bannerType,
          regionMode,
          now,
          backfillEmbedUrl,
          existing.id,
        )
        .run();

      return {
        ...existing,
        _created: false,
        organizationId,
        name,
        cdnScriptId: keptCdnScriptId,
        apiKey: keptApiKey,
        banner_type: bannerType,
        region_mode: regionMode,
        updatedAt: now,
        embedScriptUrl: backfillEmbedUrl,
      };
    }
    const backfillEmbed =
      existing.embedScriptUrl ||
      buildEmbedScriptUrl(origin, existing.cdnScriptId);
    // Banner settings on an EXISTING site.
    //
    // Callers pass a DEFAULT (gdpr) meant for new sites, and writing it over an existing
    // row silently turned a CCPA / CCPA+GDPR customer into GDPR-only — US visitors then
    // get no CCPA banner and nobody is told. Decided 2026-09-23: keep what the site has
    // ONLY when it still has a live plan (re-checkout / upgrade). Someone who cancelled
    // and is starting a NEW subscription gets the gdpr default, as before.
    //
    // Plan clamp: region_mode 'both' and banner_type 'iab' are Essential/Growth only
    // (BOTH_REGIONS_PLANS in handlers/bannerCustomization.js). Preserving them onto a
    // Free/Basic plan would hand over a paid feature, so they fall back to gdpr.
    const PAID_REGION_PLANS = ['essential', 'growth'];
    let nextBannerType = bannerType;
    let nextRegionMode = regionMode;
    if (preserveBannerSettings) {
      nextBannerType = existing.banner_type ?? bannerType;
      nextRegionMode = existing.region_mode ?? regionMode;
      const paidOk = planId ? PAID_REGION_PLANS.includes(String(planId).toLowerCase()) : true;
      if (!paidOk && String(nextRegionMode).toLowerCase() === 'both') nextRegionMode = 'gdpr';
      if (!paidOk && String(nextBannerType).toLowerCase() === 'iab') nextBannerType = 'gdpr';
    }
    // Update only banner settings - preserve permanent cdnScriptId and apiKey; freeze embed URL once set
    await db
      .prepare(
        `UPDATE Site
         SET name = ?1,
             banner_type = ?2,
             region_mode = ?3,
             updatedAt = ?4,
             embedScriptUrl = COALESCE(embedScriptUrl, ?5)
         WHERE id = ?6`,
      )
      .bind(name, nextBannerType, nextRegionMode, now, backfillEmbed, existing.id)
      .run();

    return {
      ...existing,
      _created: false,
      name,
      banner_type: nextBannerType,
      region_mode: nextRegionMode,
      updatedAt: now,
      embedScriptUrl: existing.embedScriptUrl || backfillEmbed,
      // cdnScriptId and apiKey are preserved from existing record
    };
  }

  const id = crypto.randomUUID();
  const cdnScriptId = crypto.randomUUID();
  const apiKey = crypto.randomUUID();
  const embedScriptUrl = buildEmbedScriptUrl(origin, cdnScriptId);

  await db
    .prepare(
      `INSERT INTO Site (
         id,
         organizationId,
         name,
         domain,
         cdnScriptId,
         apiKey,
         banner_type,
         region_mode,
         embedScriptUrl,
         createdAt,
         updatedAt
       )
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
    )
    .bind(
      id,
      organizationId,
      name,
      canonicalDomain,
      cdnScriptId,
      apiKey,
      bannerType,
      regionMode,
      embedScriptUrl,
      now,
      now,
    )
    .run();

  return {
    id,
    organizationId,
    name,
    domain: canonicalDomain,
    cdnScriptId,
    apiKey,
    banner_type: bannerType,
    region_mode: regionMode,
    embedScriptUrl,
    createdAt: now,
    updatedAt: now,
    _created: true,
  };
}

// --- Scripts ---

export async function saveReportedScripts(db, { siteId, scripts }) {
  await ensureSchema(db);

  for (const s of scripts) {
    const id = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO Script (
           id, siteId, scriptUrl, scriptType, category, provider, description
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        siteId,
        s.scriptUrl || '',
        s.scriptType || 'external',
        s.category || 'functional',
        s.provider || null,
        s.name || null,
      )
      .run();
  }

  return { count: scripts.length };
}

export async function recordConsent(
  db,
  { siteId, consent, ipAddress, userAgent },
) {
  await ensureSchema(db);

  const id = crypto.randomUUID();
  const expiresAt = new Date(
    Date.now() + 365 * 24 * 60 * 60 * 1000,
  ).toISOString();

  await db
    .prepare(
      `INSERT INTO Consent (
         id, siteId, ipAddress, userAgent,
         necessary, analytics, marketing, functional, social,
         consentMethod, expiresAt
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      siteId,
      truncateIp(ipAddress),
      userAgent || null,
      consent.necessary ? 1 : 0,
      consent.analytics ? 1 : 0,
      consent.marketing ? 1 : 0,
      consent.functional ? 1 : 0,
      consent.social ? 1 : 0,
      consent.method || 'custom',
      expiresAt,
    )
    .run();

  return { id, expiresAt };
}

// --- Password hashing (PBKDF2-HMAC-SHA256, safe for Workers) ---
const PBKDF2_ITERATIONS = 100000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

function toHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function fromHex(hex) {
  const arr = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) arr[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  return arr.buffer;
}

export async function hashPassword(plainPassword) {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(plainPassword),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    key,
    HASH_BYTES * 8
  );
  return `${toHex(salt)}:${toHex(bits)}`;
}

export async function verifyPassword(plainPassword, storedSaltHash) {
  const [saltHex, hashHex] = storedSaltHash.split(':');
  if (!saltHex || !hashHex) return false;
  const salt = fromHex(saltHex);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(plainPassword),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    key,
    HASH_BYTES * 8
  );
  return toHex(bits) === hashHex;
}

/**
 * Password policy shared by signup and set-password. Mirrors the client-side check in
 * PasswordSection.tsx so the two cannot drift. Returns an error string, or null when
 * the password is acceptable.
 */
export function validatePasswordPolicy(password) {
  const p = typeof password === 'string' ? password : '';
  if (p.length < 8) return 'Password must be at least 8 characters.';
  if (!/[A-Za-z]/.test(p) || !/[0-9]/.test(p)) {
    return 'Password must contain at least one letter and one number.';
  }
  return null;
}

/**
 * Accounts created by the OTP flow carry the literal sentinel 'passwordless' (see
 * createUser's default), and older rows may be NULL or empty. None of those are hashes:
 * comparing user input against them directly would let anyone sign in to those accounts
 * by typing the sentinel, so every password path must funnel them through here.
 */
export function isPasswordSet(stored) {
  const s = typeof stored === 'string' ? stored.trim() : '';
  return s !== '' && s !== 'passwordless';
}

/**
 * Verify a plaintext password against whatever format the row happens to hold.
 * `needsRehash` flags the legacy 'client:' SHA-256 rows so a successful sign-in can
 * silently upgrade them to PBKDF2 — see handleAuthLogin.
 */
export async function verifyStoredPassword({ email, password, stored }) {
  if (!isPasswordSet(stored)) return { valid: false, needsRehash: false };
  const s = String(stored).trim();
  if (s.startsWith('client:')) {
    const expected = s.slice(7).toLowerCase();
    const seed = `${(email || '').trim().toLowerCase()}|${(password || '').trim()}`;
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(seed));
    const actual = Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    return { valid: actual === expected, needsRehash: true };
  }
  if (s.includes(':')) return { valid: await verifyPassword(password, s), needsRehash: false };
  return { valid: false, needsRehash: false };
}

/**
 * Store a new PBKDF2 hash. createUser writes both passwordHash and password_hash, so
 * keep the pair in step; the fallback covers DBs that only have the camelCase column.
 */
export async function updateUserPasswordHash(db, userId, passwordHash) {
  try {
    await db
      .prepare(`UPDATE User SET passwordHash = ?1, password_hash = ?1, updatedAt = datetime('now') WHERE id = ?2`)
      .bind(passwordHash, userId)
      .run();
    return;
  } catch (e) {
    // password_hash column absent on this DB — fall through.
  }
  await db
    .prepare(`UPDATE User SET passwordHash = ?1, updatedAt = datetime('now') WHERE id = ?2`)
    .bind(passwordHash, userId)
    .run();
}

// --- Users ---

export async function getUserByEmail(db, email) {
  const user = await db
    .prepare('SELECT * FROM User WHERE email = ?1')
    .bind(email)
    .first();
  return user || null;
}

// Only these three are real signup origins. Anything else (including '' / 'pending' /
// an unrecognised plugin string) is treated as "unknown" and left NULL, so a bad caller
// can never manufacture a false 'webapp' attribution.
const SIGNUP_SOURCES = new Set(['webapp', 'webflow', 'framer']);

export function normalizeSignupSource(value) {
  const v = String(value || '').trim().toLowerCase();
  return SIGNUP_SOURCES.has(v) ? v : null;
}

/**
 * Where the account was created, straight from User.signupSource.
 * Returns null when unknown — callers must NOT fall back to 'webapp'.
 * Wrapped so a DB without the column (or without the user) can never throw.
 */
export async function getSignupSourceByEmail(db, email) {
  if (!db || !email) return null;
  try {
    const row = await db
      .prepare('SELECT signupSource FROM User WHERE email = ?1 LIMIT 1')
      .bind(String(email).trim().toLowerCase())
      .first();
    return normalizeSignupSource(row?.signupSource);
  } catch (e) {
    return null;
  }
}

/**
 * Record the signup origin on an existing row, but only if it is still blank —
 * signup origin is a first-write-wins attribution fact, so a later login/publish
 * through a different surface must never rewrite it. Never throws (the column may
 * not exist yet on an un-migrated DB).
 */
export async function setSignupSourceIfMissing(db, userId, source) {
  const normalized = normalizeSignupSource(source);
  if (!db || !userId || !normalized) return;
  try {
    await db
      .prepare(`UPDATE User SET signupSource = ?1 WHERE id = ?2 AND (signupSource IS NULL OR signupSource = '')`)
      .bind(normalized, userId)
      .run();
  } catch (e) { /* column missing on this DB — attribution only, never fatal */ }
}

export async function createUser(db, { email, name, passwordHash = 'passwordless', signupSource = null }) {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const source = normalizeSignupSource(signupSource);

  // Preferred insert: also stamps signupSource. Falls through to the long-standing
  // statements below on any DB that has not picked up the column yet.
  if (source) {
    try {
      await db
        .prepare(
          `INSERT INTO User (id, email, name, passwordHash, password_hash, signupSource, createdAt, updatedAt)
           VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?6)`
        )
        .bind(id, email.trim().toLowerCase(), (name || '').trim() || null, passwordHash, source, now)
        .run();
      return { id, email: email.trim().toLowerCase(), name: (name || '').trim() || null, signupSource: source };
    } catch (e) { /* fall through to the compatibility inserts below */ }
  }

  // Insert into both camelCase and snake_case password columns for compatibility
  try {
    await db
      .prepare(
        `INSERT INTO User (id, email, name, passwordHash, password_hash, createdAt, updatedAt)
         VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?5)`
      )
      .bind(
        id,
        email.trim().toLowerCase(),
        (name || '').trim() || null,
        passwordHash,
        now
      )
      .run();
  } catch (e) {
    // Fallback for environments where password_hash column does not exist
    await db
      .prepare(
        `INSERT INTO User (id, email, name, passwordHash, createdAt, updatedAt)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)`
      )
      .bind(
        id,
        email.trim().toLowerCase(),
        (name || '').trim() || null,
        passwordHash,
        now
      )
      .run();
  }

  // Reached only when the signupSource-aware insert above was skipped or failed.
  // Best-effort second write so the attribution still lands where the column exists.
  if (source) await setSignupSourceIfMissing(db, id, source);

  return { id, email: email.trim().toLowerCase(), name: (name || '').trim() || null, signupSource: source };
}

export async function getUserById(db, id) {
  const user = await db
    .prepare('SELECT * FROM User WHERE id = ?1')
    .bind(id)
    .first();
  return user || null;
}

export async function updateUserBillingEmail(db, userId, billingEmail) {
  await db
    .prepare(`UPDATE User SET billingEmail = ?1, updatedAt = datetime('now') WHERE id = ?2`)
    .bind(billingEmail || null, userId)
    .run();
  return getUserById(db, userId);
}

// --- Account ownership transfer ---

/**
 * Rename the account in place: swap the User row's email + name to the new owner.
 * Every downstream record (Organization.ownerUserId, Site.organizationId, Subscription,
 * Consent, …) references this user by id — never the email string — so this single
 * update effectively transfers the whole account. Also keeps the Organization display
 * name in sync when it was derived from the previous owner's name ("X's Organization").
 */
export async function renameUserAccount(db, userId, { email, name }) {
  const normEmail = String(email || '').trim().toLowerCase();
  const trimmedName = (name || '').trim() || null;
  await db
    .prepare(`UPDATE User SET email = ?1, name = ?2, updatedAt = datetime('now') WHERE id = ?3`)
    .bind(normEmail, trimmedName, userId)
    .run();
  return getUserById(db, userId);
}

/** Revoke every active session for a user (forces re-login — used after a transfer). */
export async function deleteSessionsForUser(db, userId) {
  await db.prepare(`DELETE FROM Session WHERE userId = ?1`).bind(userId).run();
  return { deleted: true };
}

/** Mark any still-pending transfers for this user as cancelled (single active request at a time). */
/** True when this User row has proven ownership of its email address. */
export function isEmailVerified(user) {
  if (!user) return false;
  const v = user.emailVerifiedAt ?? user.emailverifiedat ?? null;
  return typeof v === 'string' && v.trim() !== '';
}

/** Stamp the address as proven. Idempotent — re-verifying keeps the first timestamp. */
export async function markUserEmailVerified(db, userId) {
  try {
    await db
      .prepare(`UPDATE User SET emailVerifiedAt = datetime('now'), updatedAt = datetime('now') WHERE id = ?1 AND (emailVerifiedAt IS NULL OR emailVerifiedAt = '')`)
      .bind(userId)
      .run();
  } catch (e) {
    // Column missing on a DB that has not run ensureSchema yet — non-fatal.
  }
}

/** Supersede any outstanding links for this user, so only the newest one works. */
export async function cancelPendingEmailVerifications(db, userId) {
  try {
    await db
      .prepare(`UPDATE EmailVerificationToken SET status = 'cancelled' WHERE userId = ?1 AND status = 'pending'`)
      .bind(userId)
      .run();
  } catch (e) {}
}

export async function createEmailVerificationToken(db, { userId, email, tokenHash, ttlMinutes = 1440 }) {
  const id = crypto.randomUUID();
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();
  await db
    .prepare(
      `INSERT INTO EmailVerificationToken (id, userId, email, tokenHash, status, createdAt, expiresAt)
       VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6)`,
    )
    .bind(id, userId, String(email || '').trim().toLowerCase(), tokenHash, createdAt, expiresAt)
    .run();
  return { id, expiresAt };
}

export async function getEmailVerificationTokenById(db, id) {
  return db.prepare(`SELECT * FROM EmailVerificationToken WHERE id = ?1`).bind(id).first();
}

export async function markEmailVerificationTokenUsed(db, id) {
  await db
    .prepare(`UPDATE EmailVerificationToken SET status = 'used', usedAt = datetime('now') WHERE id = ?1`)
    .bind(id)
    .run();
}

export async function cancelPendingOwnershipTransfers(db, userId) {
  await db
    .prepare(`UPDATE OwnershipTransfer SET status = 'cancelled' WHERE userId = ?1 AND status = 'pending'`)
    .bind(userId)
    .run();
}

export async function createOwnershipTransfer(
  db,
  { userId, currentEmail, newEmail, newName, tokenHash, ttlMinutes = 60 },
) {
  const id = crypto.randomUUID();
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();

  await db
    .prepare(
      `INSERT INTO OwnershipTransfer
       (id, userId, currentEmail, newEmail, newName, tokenHash, status, createdAt, expiresAt)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, ?8)`,
    )
    .bind(
      id,
      userId,
      String(currentEmail || '').trim().toLowerCase(),
      String(newEmail || '').trim().toLowerCase(),
      (newName || '').trim() || null,
      tokenHash,
      createdAt,
      expiresAt,
    )
    .run();

  return { id, createdAt, expiresAt };
}

export async function getOwnershipTransferById(db, id) {
  if (!id) return null;
  const row = await db
    .prepare(`SELECT * FROM OwnershipTransfer WHERE id = ?1`)
    .bind(id)
    .first();
  return row || null;
}

export async function incrementOwnershipTransferAttempts(db, id) {
  await db
    .prepare(`UPDATE OwnershipTransfer SET attempts = attempts + 1 WHERE id = ?1`)
    .bind(id)
    .run();
}

export async function markOwnershipTransferAuthorized(db, id) {
  await db
    .prepare(`UPDATE OwnershipTransfer SET status = 'authorized', authorizedAt = datetime('now') WHERE id = ?1`)
    .bind(id)
    .run();
}
// --- Site verification ---

export async function updateSiteName(db, siteId, name) {
  await db
    .prepare(`UPDATE Site SET name = ?1, updatedAt = datetime('now') WHERE id = ?2`)
    .bind(name, siteId)
    .run();
  return getSiteById(db, siteId);
}

/**
 * PATCH site: update display name; optionally update canonical domain (Site URL column).
 * Domain is globally unique — rejects if another site already uses the new host.
 */
export async function updateSiteFromPatch(db, siteId, { name, domain: domainInput }) {
  await ensureSchema(db);
  const nameTrim = String(name || '').trim();
  if (!nameTrim) {
    const e = new Error('name is required');
    e.code = 'NAME_REQUIRED';
    throw e;
  }

  const existing = await getSiteById(db, siteId);
  if (!existing) {
    return null;
  }

  const orgId = String(existing.organizationId ?? existing.organizationid ?? '');
  if (orgId) {
    const dupName = await db
      .prepare(
        `SELECT id FROM Site WHERE organizationId = ?1 AND id != ?2 AND LOWER(TRIM(COALESCE(name,''))) = LOWER(?3)`,
      )
      .bind(orgId, siteId, nameTrim)
      .first();
    if (dupName) {
      const e = new Error(
        'This site name is already used by another site in your account.',
      );
      e.code = 'DUPLICATE_SITE_NAME';
      throw e;
    }
  }

  const currentNorm = normalizeDomain(existing.domain || '');
  const hasNewDomain =
    domainInput != null && String(domainInput).trim() !== '';
  const newNorm = hasNewDomain ? normalizeDomain(domainInput) : '';

  if (!hasNewDomain || !newNorm || newNorm === currentNorm) {
    await db
      .prepare(`UPDATE Site SET name = ?1, updatedAt = datetime('now') WHERE id = ?2`)
      .bind(nameTrim, siteId)
      .run();
    return getSiteById(db, siteId);
  }

  const conflict = await db
    .prepare(
      'SELECT id, organizationId FROM Site WHERE LOWER(domain) = LOWER(?1) AND id != ?2',
    )
    .bind(newNorm, siteId)
    .first();
  if (conflict) {
    const existingOrg = String(existing.organizationId ?? existing.organizationid ?? '');
    const conflictOrg = String(conflict.organizationId ?? conflict.organizationid ?? '');
    const sameOrg = existingOrg && conflictOrg && existingOrg === conflictOrg;
    const e = new Error(
      sameOrg
        ? 'This website URL is already used by another site in your account.'
        : 'This website URL is already registered to another ConsentBit account.',
    );
    e.code = sameOrg ? 'DOMAIN_EXISTS_SAME_ACCOUNT' : 'DOMAIN_EXISTS_OTHER_ACCOUNT';
    throw e;
  }

  await db
    .prepare(
      `UPDATE Site SET name = ?1, domain = ?2, updatedAt = datetime('now') WHERE id = ?3`,
    )
    .bind(nameTrim, newNorm, siteId)
    .run();
  return getSiteById(db, siteId);
}

export async function markSiteVerified(db, siteId, scriptUrl) {
  if (!siteId) return; // nothing to do

  await db
    .prepare(
      `
      UPDATE Site
      SET verified = 1,
          verified_at = datetime('now')
      WHERE id = ?1
    `,
    )
    .bind(siteId)
    .run();
}

// --- Sessions ---

export async function createSession(db, { userId }) {
  const id = crypto.randomUUID();
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(
    now.getTime() + 30 * 24 * 60 * 60 * 1000,
  ).toISOString();

  await db
    .prepare(
      `INSERT INTO Session (id, userId, createdAt, expiresAt)
       VALUES (?1, ?2, ?3, ?4)`,
    )
    .bind(id, userId, createdAt, expiresAt)
    .run();

  return { id, userId, createdAt, expiresAt };
}

export async function getSessionById(db, id) {
  if (!id) return null;
  const session = await db
    // julianday: expiresAt is ISO, so a text compare against datetime('now') let a
    // session outlive its expiry until the end of that UTC day.
    .prepare('SELECT * FROM Session WHERE id = ?1 AND julianday(expiresAt) > julianday(\'now\')')
    .bind(id)
    .first();
  return session || null;
}

export async function deleteSessionById(db, id) {
  if (!id) return { deleted: false };
  await db.prepare(`DELETE FROM Session WHERE id = ?1`).bind(id).run();
  return { deleted: true };
}

// --- Organizations ---

export async function createOrganization(db, { ownerUserId, name }) {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO Organization (id, ownerUserId, name, createdAt)
       VALUES (?1, ?2, ?3, ?4)`,
    )
    .bind(id, ownerUserId, name, createdAt)
    .run();

  return { id, ownerUserId, name, createdAt };
}

export async function addOrganizationMember(
  db,
  { organizationId, userId, role },
) {
  const joinedAt = new Date().toISOString();

  await db
    .prepare(
      `INSERT OR IGNORE INTO OrganizationMember
       (organizationId, userId, role, joinedAt)
       VALUES (?1, ?2, ?3, ?4)`,
    )
    .bind(organizationId, userId, role, joinedAt)
    .run();
}

/**
 * New app convention: one Organization per user.
 * Creates the org on-demand (no explicit user prompt) and ensures membership exists.
 */
export async function getOrCreateOrganizationForUser(
  db,
  { userId, organizationName } = {},
) {
  await ensureSchema(db);
  if (!userId) return null;

  const existing = await db
    .prepare('SELECT * FROM Organization WHERE ownerUserId = ?1 ORDER BY createdAt ASC LIMIT 1')
    .bind(userId)
    .first();

  if (existing?.id) {
    // Make sure owner membership exists (idempotent).
    await addOrganizationMember(db, { organizationId: existing.id, userId, role: 'owner' });
    return existing;
  }

  const name = (organizationName || '').trim() || 'My Organization';
  const org = await createOrganization(db, { ownerUserId: userId, name });
  await addOrganizationMember(db, { organizationId: org.id, userId, role: 'owner' });
  return org;
}

export async function getOrganizationsForUser(db, userId) {
  const { results } = await db
    .prepare(
      `SELECT o.*
       FROM Organization o
       JOIN OrganizationMember m ON m.organizationId = o.id
       WHERE m.userId = ?1
       ORDER BY o.createdAt ASC`,
    )
    .bind(userId)
    .all();
  return results || [];
}

export async function getOrganizationMember(db, userId, organizationId) {
  if (!userId || !organizationId) return null;
  const row = await db
    .prepare('SELECT * FROM OrganizationMember WHERE userId = ?1 AND organizationId = ?2')
    .bind(userId, organizationId)
    .first();
  return row || null;
}

// --- Scan-related database operations ---

/**
 * Create a scan history record
 * id is optional; if not provided, a UUID is generated.
 */
export async function createScanHistory(db, { id, siteId, scanUrl, scriptsFound, cookiesFound, scanDuration, scanStatus }) {
  await ensureSchema(db);

  const scanHistoryId = id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  const duration = scanDuration === undefined ? null : scanDuration;
  const status = scanStatus ?? 'completed';

  await db
    .prepare(
      `INSERT INTO ScanHistory (id, siteId, scanUrl, scriptsFound, cookiesFound, scanDuration, scanStatus, createdAt)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    )
    .bind(
      scanHistoryId,
      siteId,
      scanUrl,
      scriptsFound ?? 0,
      cookiesFound ?? 0,
      duration,
      status,
      now,
    )
    .run();

  return { scanHistoryId, createdAt: now };
}

/**
 * Insert or update a cookie
 */
export async function upsertCookie(db, { siteId, scanHistoryId, cookie, now }) {
  await ensureSchema(db);

  // Coerce undefined to null for D1 (D1 rejects undefined)
  const v = (x) => (x === undefined ? null : x);
  const name = v(cookie?.name) ?? '';
  const domain = cookie?.domain ? String(cookie.domain).trim() : '';
  const path = (v(cookie?.path) || '/');
  const category = (v(cookie?.category) || 'uncategorized'); // NOT NULL
  const provider = v(cookie?.provider);
  const description = v(cookie?.description);
  const expires = v(cookie?.expires);
  const httpOnly = cookie?.httpOnly ? 1 : 0;
  const secure = cookie?.secure ? 1 : 0;
  const sameSite = v(cookie?.sameSite);
  const isExpected = cookie?.isExpected ? 1 : 0;
  const source = v(cookie?.source);
  const ts = v(now) || new Date().toISOString();

  const bindValues = [
    { i: 1, key: 'cookieId', val: crypto.randomUUID() },
    { i: 2, key: 'siteId', val: siteId },
    { i: 3, key: 'scanHistoryId', val: scanHistoryId },
    { i: 4, key: 'name', val: name },
    { i: 5, key: 'domain', val: domain },
    { i: 6, key: 'path', val: path },
    { i: 7, key: 'category', val: category },
    { i: 8, key: 'provider', val: provider },
    { i: 9, key: 'description', val: description },
    { i: 10, key: 'expires', val: expires },
    { i: 11, key: 'httpOnly', val: httpOnly },
    { i: 12, key: 'secure', val: secure },
    { i: 13, key: 'sameSite', val: sameSite },
    { i: 14, key: 'isExpected', val: isExpected },
    { i: 15, key: 'source', val: source },
    { i: 16, key: 'firstSeenAt', val: ts },
    { i: 17, key: 'lastSeenAt', val: ts },
  ];
  for (const { key, val } of bindValues) {
    if (val === undefined) {
      console.error('[db] upsertCookie undefined bind:', key, 'full cookie:', JSON.stringify(cookie));
    }
  }

  const cookieId = bindValues[0].val;
  try {
    await db
      .prepare(
        `INSERT INTO Cookie (id, siteId, scanHistoryId, name, domain, path, category, provider, description, expires, httpOnly, secure, sameSite, isExpected, source, firstSeenAt, lastSeenAt)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
         ON CONFLICT(siteId, name, domain) DO UPDATE SET
           lastSeenAt = excluded.lastSeenAt,
           scanHistoryId = excluded.scanHistoryId,
           source = excluded.source,
           category = excluded.category,
           provider = excluded.provider,
           description = CASE 
             WHEN excluded.description IS NOT NULL THEN excluded.description
             ELSE Cookie.description
           END`,
      )
      .bind(
        cookieId,
        siteId,
        scanHistoryId,
        name,
        domain,
        path,
        category,
        provider,
        description,
        expires,
        httpOnly,
        secure,
        sameSite,
        isExpected,
        source,
        ts,
        ts,
      )
      .run();
    return { success: true, cookieId };
  } catch (insertErr) {
    console.error('[db] Failed to insert cookie:', insertErr);
    return { success: false, error: insertErr.message };
  }
}

/**
 * Insert or update multiple cookies using D1 batch for maximum speed.
 */
export async function upsertCookies(db, { siteId, scanHistoryId, cookies }) {
  await ensureSchema(db);
  // Our own consent-id cookie is never a tracker; keep it out of every inventory.
  cookies = (cookies || []).filter((c) => !/^consentbit[-_]/i.test(String(c?.name || '')));
  if (!cookies || cookies.length === 0) return [];

  const now = new Date().toISOString();
  const v = (x) => (x === undefined ? null : x);

  const statements = cookies.map((cookie) => {
    const name = v(cookie?.name) ?? '';
    const domain = cookie?.domain ? String(cookie.domain).trim() : '';
    const path = v(cookie?.path) || '/';
    const category = v(cookie?.category) || 'uncategorized';
    const provider = v(cookie?.provider);
    const description = v(cookie?.description);
    const expires = v(cookie?.expires);
    const httpOnly = cookie?.httpOnly ? 1 : 0;
    const secure = cookie?.secure ? 1 : 0;
    const sameSite = v(cookie?.sameSite);
    const isExpected = cookie?.isExpected ? 1 : 0;
    const source = v(cookie?.source);
    const cookieId = crypto.randomUUID();

    return db
      .prepare(
        `INSERT INTO Cookie (id, siteId, scanHistoryId, name, domain, path, category, provider, description, expires, httpOnly, secure, sameSite, isExpected, source, firstSeenAt, lastSeenAt)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
         ON CONFLICT(siteId, name, domain) DO UPDATE SET
           lastSeenAt = excluded.lastSeenAt,
           scanHistoryId = excluded.scanHistoryId,
           source = excluded.source,
           category = excluded.category,
           provider = excluded.provider,
           isExpected = excluded.isExpected,
           description = CASE
             WHEN excluded.description IS NOT NULL THEN excluded.description
             ELSE Cookie.description
           END`,
      )
      .bind(cookieId, siteId, scanHistoryId, name, domain, path, category, provider, description, expires, httpOnly, secure, sameSite, isExpected, source, now, now);
  });

  try {
    await db.batch(statements);
    return cookies.map(() => ({ success: true }));
  } catch (err) {
    console.error('[db] upsertCookies batch failed:', err);
    return cookies.map(() => ({ success: false, error: err.message }));
  }
}

/**
 * Insert or update a script
 */
export async function upsertScript(db, { siteId, scriptUrl, category, scriptType = 'external' }) {
  await ensureSchema(db);
  
  const scriptId = crypto.randomUUID();
  const now = new Date().toISOString();
  
  try {
    await db
      .prepare(
        `INSERT INTO Script (id, siteId, scriptUrl, category, scriptType, createdAt)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(siteId, scriptUrl) DO UPDATE SET
           category = excluded.category`,
      )
      .bind(scriptId, siteId, scriptUrl, category, scriptType, now)
      .run();
    return { success: true, scriptId };
  } catch (insertErr) {
    console.error('[db] Failed to insert script:', insertErr);
    return { success: false, error: insertErr.message };
  }
}

/**
 * Insert or update multiple scripts in batch
 */
export async function upsertScripts(db, { siteId, scripts }) {
  await ensureSchema(db);
  
  const results = [];
  
  for (const script of scripts) {
    const result = await upsertScript(db, {
      siteId,
      scriptUrl: script.url || script,
      category: script.category || 'uncategorized',
      scriptType: script.type || 'external',
    });
    results.push(result);
  }
  
  return results;
}

// src/services/scanDb.ts

export async function ensureScanSchema(db) {
  await db
    .prepare(`
      CREATE TABLE IF NOT EXISTS Script (
        id TEXT PRIMARY KEY,
        siteId TEXT NOT NULL,
        scriptUrl TEXT NOT NULL,
        scriptType TEXT,
        category TEXT NOT NULL,
        provider TEXT,
        description TEXT,
        detected INTEGER DEFAULT 0,
        blocked INTEGER DEFAULT 1,
        createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (siteId) REFERENCES Site(id) ON DELETE CASCADE
      )
    `)
    .run();

  await db
    .prepare(`
      CREATE TABLE IF NOT EXISTS ScanHistory (
        id TEXT PRIMARY KEY,
        siteId TEXT NOT NULL,
        scanUrl TEXT,
        scriptsFound INTEGER DEFAULT 0,
        cookiesFound INTEGER DEFAULT 0,
        scanDuration INTEGER,
        scanStatus TEXT DEFAULT 'completed',
        createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (siteId) REFERENCES Site(id) ON DELETE CASCADE
      )
    `)
    .run();

  // Unique index on siteId + scriptUrl
  try {
    await db
      .prepare(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_script_site_url ON Script(siteId, scriptUrl)
      `)
      .run();
  } catch (e) {
    // Ignore if index already exists
  }
}

export async function insertScripts(
  db,
  siteId,
  scripts
) {
  const now = new Date().toISOString();
  let inserted = 0;

  const insertStmt = db.prepare(`
    INSERT INTO Script (id, siteId, scriptUrl, category, scriptType, createdAt)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(siteId, scriptUrl) DO UPDATE SET
      category = excluded.category,
      createdAt = excluded.createdAt
  `);

  for (const src of scripts) {
    const category = categorize(src);
    const id = crypto.randomUUID();

    try {
      await insertStmt
        .bind(id, siteId, src, category, 'external', now)
        .run();
      inserted++;
    } catch (err) {
      console.error('[ScanScripts] Failed to insert script:', err);
      // Continue with next script
    }
  }

  return inserted;
}

export async function recordScanHistory(
  db,
  siteId,
  scanUrl,
  scriptsFound,
  cookiesFound = 0,
  scanDuration
) {
  const now = new Date().toISOString();
  const scanHistoryId = crypto.randomUUID();

  await db
    .prepare(`
      INSERT INTO ScanHistory (id, siteId, scanUrl, scriptsFound, cookiesFound, scanDuration, scanStatus, createdAt)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
    `)
    .bind(
      scanHistoryId,
      siteId,
      scanUrl,
      scriptsFound,
      cookiesFound,
      scanDuration,
      'completed',
      now
    )
    .run();

  return scanHistoryId;
}

function categorize(src) {
  try {
    const u = new URL(src);
    const host = u.hostname;

    if (
      host.includes('google-analytics.com') ||
      src.includes('gtag/js') ||
      host.includes('googletagmanager.com')
    ) {
      return 'analytics';
    }
    if (
      host.includes('facebook.com') ||
      host.includes('fbcdn.net') ||
      host.includes('doubleclick.net') ||
      host.includes('ads.')
    ) {
      return 'marketing';
    }
    if (
      host.includes('hotjar.com') ||
      host.includes('intercom.io') ||
      host.includes('fullstory.com')
    ) {
      return 'behavioral';
    }
    return 'uncategorized';
  } catch (e) {
    return 'uncategorized';
  }
}

// --- Banner Customization helpers ---

export async function getBannerCustomization(db, siteId) {
  try {
    const result = await db
      .prepare('SELECT * FROM BannerCustomization WHERE siteId = ?1')
      .bind(siteId)
      .first();
    // result is returned below
    return result || null;
  } catch (error) {
    console.error('[db] Error getting banner customization:', error);
    return null;
  }
}

// --- Scheduled Scan helpers ---

export async function getScheduledScans(db, siteId) {
  try {
    const { results } = await db
      .prepare(
        'SELECT * FROM ScheduledScan WHERE siteId = ?1 AND isActive = 1 ORDER BY scheduledAt ASC'
      )
      .bind(siteId)
      .all();
    return results || [];
  } catch (error) {
    console.error('[db] Error getting scheduled scans:', error);
    return [];
  }
}

export async function createScheduledScan(db, { siteId, scheduledAt, frequency = 'once' }) {
  try {
    const id = `scheduled-${siteId}-${Date.now()}`;
    const now = new Date().toISOString();
    
    // First run always fires at the user-selected scheduledAt. Subsequent runs are
    // advanced by one period in calculateNextRunAt after the cron executes.
    const nextRunAt = scheduledAt;

    await db
      .prepare(
        `INSERT INTO ScheduledScan (id, siteId, scheduledAt, frequency, isActive, nextRunAt, createdAt, updatedAt)
         VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?7)`
      )
      .bind(id, siteId, scheduledAt, frequency, nextRunAt, now, now)
      .run();

    return { success: true, id };
  } catch (error) {
    console.error('[db] Error creating scheduled scan:', error);
    return { success: false, error: error.message };
  }
}

export async function deleteScheduledScan(db, id) {
  try {
    await db
      .prepare('UPDATE ScheduledScan SET isActive = 0, updatedAt = ?1 WHERE id = ?2')
      .bind(new Date().toISOString(), id)
      .run();
    return { success: true };
  } catch (error) {
    console.error('[db] Error deleting scheduled scan:', error);
    return { success: false, error: error.message };
  }
}

export async function getDueScheduledScans(db) {
  try {
    const now = new Date().toISOString();
    const { results } = await db
      .prepare(
        'SELECT * FROM ScheduledScan WHERE isActive = 1 AND nextRunAt <= ?1'
      )
      .bind(now)
      .all();
    return results || [];
  } catch (error) {
    console.error('[db] Error getting due scheduled scans:', error);
    return [];
  }
}

// Atomically claim a due scheduled scan BEFORE running it, so overlapping cron
// invocations can't run the same schedule twice (which was creating duplicate scan
// rows). The UPDATE is guarded by the nextRunAt value the caller read — once the first
// invocation advances/deactivates it, concurrent invocations no longer match and get
// changes=0. Returns true only for the invocation that actually claimed the row.
export async function claimDueScheduledScan(db, { id, currentNextRunAt, once, newNextRunAt, now }) {
  try {
    const res = once
      ? await db
          .prepare('UPDATE ScheduledScan SET isActive = 0, lastRunAt = ?1, updatedAt = ?1 WHERE id = ?2 AND isActive = 1 AND nextRunAt = ?3')
          .bind(now, id, currentNextRunAt)
          .run()
      : await db
          .prepare('UPDATE ScheduledScan SET nextRunAt = ?1, lastRunAt = ?2, updatedAt = ?2 WHERE id = ?3 AND isActive = 1 AND nextRunAt = ?4')
          .bind(newNextRunAt, now, id, currentNextRunAt)
          .run();
    return (res?.meta?.changes || 0) > 0;
  } catch (error) {
    console.error('[db] claimDueScheduledScan failed:', error?.message);
    return false;
  }
}

export async function updateScheduledScanAfterRun(db, id, lastRunAt, nextRunAt) {
  try {
    await db
      .prepare('UPDATE ScheduledScan SET lastRunAt = ?1, nextRunAt = ?2, updatedAt = ?3 WHERE id = ?4')
      .bind(lastRunAt, nextRunAt, new Date().toISOString(), id)
      .run();
    return { success: true };
  } catch (error) {
    console.error('[db] Error updating scheduled scan after run:', error);
    return { success: false, error: error.message };
  }
}

export async function deactivateScheduledScan(db, id, lastRunAt) {
  try {
    await db
      .prepare('UPDATE ScheduledScan SET isActive = 0, lastRunAt = ?1, updatedAt = ?2 WHERE id = ?3')
      .bind(lastRunAt, new Date().toISOString(), id)
      .run();
    return { success: true };
  } catch (error) {
    console.error('[db] Error deactivating scheduled scan:', error);
    return { success: false, error: error.message };
  }
}

export function calculateNextRunAt(scheduledAt, frequency, currentNextRunAt = null) {
  const baseDate = currentNextRunAt ? new Date(currentNextRunAt) : new Date(scheduledAt);
  
  if (frequency === 'daily') {
    const next = new Date(baseDate);
    next.setDate(next.getDate() + 1);
    return next.toISOString();
  } else if (frequency === 'weekly') {
    const next = new Date(baseDate);
    next.setDate(next.getDate() + 7);
    return next.toISOString();
  } else if (frequency === 'monthly') {
    const next = new Date(baseDate);
    next.setMonth(next.getMonth() + 1);
    return next.toISOString();
  }
  
  return scheduledAt; // 'once' - return original scheduledAt
}

export async function saveBannerCustomization(db, siteId, customization) {
  try {
    const now = new Date().toISOString();
    const id = `banner-custom-${siteId}`;


    const translationsJson = customization.translations != null
      ? (typeof customization.translations === 'string' ? customization.translations : JSON.stringify(customization.translations))
      : null;

    await db
      .prepare(`
        INSERT INTO BannerCustomization (
          id, siteId, position, backgroundColor, textColor, headingColor,
          acceptButtonBg, acceptButtonText, rejectButtonBg, rejectButtonText,
          customiseButtonBg, customiseButtonText, saveButtonBg, saveButtonText,
          backButtonBg, backButtonText, doNotSellButtonBg, doNotSellButtonText,
          privacyPolicyUrl, bannerBorderRadius, buttonBorderRadius,
          stopScroll, footerLink, animationEnabled, preferencePosition, centerAnimationDirection,
          language, autoDetectLanguage, translations, cookieExpirationDays,
          showBannerLogo, bannerLogoPosition, configJson,
          contentEditedFromWebapp,
          createdAt, updatedAt
        ) VALUES (
          ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36
        )
        ON CONFLICT(siteId) DO UPDATE SET
          position = ?3,
          backgroundColor = ?4,
          textColor = ?5,
          headingColor = ?6,
          acceptButtonBg = ?7,
          acceptButtonText = ?8,
          rejectButtonBg = ?9,
          rejectButtonText = ?10,
          customiseButtonBg = ?11,
          customiseButtonText = ?12,
          saveButtonBg = ?13,
          saveButtonText = ?14,
          backButtonBg = ?15,
          backButtonText = ?16,
          doNotSellButtonBg = ?17,
          doNotSellButtonText = ?18,
          privacyPolicyUrl = ?19,
          bannerBorderRadius = ?20,
          buttonBorderRadius = ?21,
          stopScroll = ?22,
          footerLink = ?23,
          animationEnabled = ?24,
          preferencePosition = ?25,
          centerAnimationDirection = ?26,
          language = ?27,
          autoDetectLanguage = ?28,
          translations = COALESCE(?29, translations),
          cookieExpirationDays = ?30,
          showBannerLogo = ?31,
          bannerLogoPosition = ?32,
          configJson = ?33,
          contentEditedFromWebapp = ?34,
          updatedAt = ?36
      `)
      .bind(
        id,
        siteId,
        customization.position || 'bottom-left',
        customization.backgroundColor || '#ffffff',
        customization.textColor || '#334155',
        customization.headingColor || '#0f172a',
        customization.acceptButtonBg || '#0284c7',
        customization.acceptButtonText || '#ffffff',
        customization.rejectButtonBg || '#ffffff',
        customization.rejectButtonText || '#334155',
        customization.customiseButtonBg || '#ffffff',
        customization.customiseButtonText || '#334155',
        customization.saveButtonBg || '#ffffff',
        customization.saveButtonText || '#334155',
        customization.backButtonBg || '#ffffff',
        customization.backButtonText || '#334155',
        customization.doNotSellButtonBg || '#ffffff',
        customization.doNotSellButtonText || '#334155',
        customization.privacyPolicyUrl || null,
        customization.bannerBorderRadius || '0.375rem',
        customization.buttonBorderRadius || '0.375rem',
        customization.stopScroll ? 1 : 0,
        customization.footerLink ? 1 : 0,
        customization.animationEnabled !== undefined ? (customization.animationEnabled ? 1 : 0) : 1,
        customization.preferencePosition || 'center',
        customization.centerAnimationDirection || 'fade',
        customization.language || 'en',
        customization.autoDetectLanguage ? 1 : 0,
        translationsJson,
        customization.cookieExpirationDays != null ? Math.max(1, Math.min(365, Number(customization.cookieExpirationDays) || 30)) : 30,
        customization.showBannerLogo !== undefined ? (customization.showBannerLogo ? 1 : 0) : 1,
        customization.bannerLogoPosition || 'left',
        customization.configJson != null
          ? (typeof customization.configJson === 'string' ? customization.configJson : JSON.stringify(customization.configJson))
          : null,
        customization.contentEditedFromWebapp ? 1 : 0,
        now,
        now
      )
      .run();

    if (customization.hideBranding !== undefined) {
      const brandFlag = customization.hideBranding ? 1 : 0;
      const writeBrandFlag = () =>
        db
          .prepare(`UPDATE BannerCustomization SET hideBranding = ?1 WHERE siteId = ?2`)
          .bind(brandFlag, siteId)
          .run();
      try {
        await writeBrandFlag();
      } catch (_) {
        // Column not there yet on this isolate — add it and retry once.
        try {
          await db
            .prepare(`ALTER TABLE BannerCustomization ADD COLUMN hideBranding INTEGER DEFAULT 0`)
            .run();
          await writeBrandFlag();
        } catch (brandErr) {
          console.warn('[db] hideBranding write skipped:', brandErr?.message);
        }
      }
    }

    return { success: true };
  } catch (error) {
    console.error('[db] Error saving banner customization:', error);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Webflow App OAuth (Data Client) — token/state persistence
// Ported from the test worker so this (production) worker can serve the
// /api/webflow/oauth/* + /publish + /domains routes the Designer app calls.
// ---------------------------------------------------------------------------

/** Issue a short-lived CSRF state for the OAuth authorize → callback round-trip. */
export async function createWebflowOAuthState(db, { state, returnTo = '', ttlMinutes = 10 } = {}) {
  await ensureSchema(db);
  const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
  await db
    .prepare(
      `INSERT INTO WebflowOAuthState (state, returnTo, expiresAt, createdAt)
       VALUES (?1, ?2, ?3, datetime('now'))
       ON CONFLICT(state) DO UPDATE SET returnTo = excluded.returnTo, expiresAt = excluded.expiresAt`,
    )
    .bind(state, returnTo || '', expiresAt)
    .run();
  return { state, expiresAt };
}

/**
 * Validate and consume an OAuth state. Returns the row ({ state, returnTo })
 * if it exists and is unexpired, else null. The row is deleted either way.
 */
export async function consumeWebflowOAuthState(db, state) {
  await ensureSchema(db);
  if (!state) return null;
  const row = await db
    .prepare(`SELECT state, returnTo FROM WebflowOAuthState WHERE state = ?1 AND expiresAt > datetime('now')`)
    .bind(state)
    .first();
  await db.prepare(`DELETE FROM WebflowOAuthState WHERE state = ?1`).bind(state).run();
  return row || null;
}

/**
 * Persist an access token (one row per Webflow user) plus a per-site index.
 * Upserts so re-authorizing refreshes the stored token.
 */
export async function saveWebflowOAuthToken(
  db,
  { userKey, accessToken, tokenType = 'bearer', scope = null, authorizedBy = null, sites = [] } = {},
) {
  await ensureSchema(db);
  if (!userKey || !accessToken) throw new Error('saveWebflowOAuthToken: userKey and accessToken are required');

  await db
    .prepare(
      `INSERT INTO WebflowOAuthToken (userKey, accessToken, tokenType, scope, authorizedBy, createdAt, updatedAt)
       VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'), datetime('now'))
       ON CONFLICT(userKey) DO UPDATE SET
         accessToken = excluded.accessToken,
         tokenType   = excluded.tokenType,
         scope       = excluded.scope,
         authorizedBy = excluded.authorizedBy,
         updatedAt   = datetime('now')`,
    )
    .bind(
      userKey,
      accessToken,
      tokenType,
      scope,
      authorizedBy ? JSON.stringify(authorizedBy) : null,
    )
    .run();

  for (const s of sites) {
    if (!s?.id) continue;
    await db
      .prepare(
        `INSERT INTO WebflowOAuthSite (siteId, userKey, accessToken, displayName, shortName, createdAt, updatedAt)
         VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'), datetime('now'))
         ON CONFLICT(siteId) DO UPDATE SET
           userKey     = excluded.userKey,
           accessToken = excluded.accessToken,
           displayName = excluded.displayName,
           shortName   = excluded.shortName,
           updatedAt   = datetime('now')`,
      )
      .bind(s.id, userKey, accessToken, s.displayName || null, s.shortName || null)
      .run();
  }
  return { userKey, sites: sites.length };
}

/** Look up the stored token + metadata for a Webflow site id. */
export async function getWebflowOAuthTokenBySite(db, siteId) {
  await ensureSchema(db);
  if (!siteId) return null;
  const row = await db
    .prepare(`SELECT * FROM WebflowOAuthSite WHERE siteId = ?1`)
    .bind(siteId)
    .first();
  return row || null;
}

/** Look up the stored token row for a Webflow user id. */
export async function getWebflowOAuthTokenByUser(db, userKey) {
  await ensureSchema(db);
  if (!userKey) return null;
  const row = await db
    .prepare(`SELECT * FROM WebflowOAuthToken WHERE userKey = ?1`)
    .bind(userKey)
    .first();
  if (row && row.authorizedBy) {
    try { row.authorizedBy = JSON.parse(row.authorizedBy); } catch { /* leave as string */ }
  }
  return row || null;
}

/**
 * Resolve a Webflow OAuth token for a site, migrating live (v1) users on the fly.
 * D1 first; falls back to the WEBFLOW_AUTHENTICATION KV (keyed by site id) and
 * backfills D1 once. Returns null when no usable token exists anywhere.
 */
export async function resolveWebflowOAuthToken(db, kv, siteId, siteMeta = {}) {
  await ensureSchema(db);
  if (!siteId) return null;

  // 1. D1 first — the steady state once a user has been migrated.
  const existing = await db
    .prepare(`SELECT * FROM WebflowOAuthSite WHERE siteId = ?1`)
    .bind(siteId)
    .first();
  if (existing?.accessToken) return { ...existing, source: 'db' };

  // KV fallback + D1 backfill — DISABLED 2026-10-16. D1 only: no token row → null →
  // the user re-authorizes the app (which writes the token to D1).
  console.warn(`[KV-OFF] resolveWebflowOAuthToken: no D1 WebflowOAuthSite token for siteId=${siteId} → re-authorize`);
  return null;
  /*
  // 2. KV fallback — live v1 users still live here.
  if (!kv) return null;
  let kvEntry = null;
  try {
    const raw = await kv.get(siteId);
    kvEntry = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
  } catch {
    kvEntry = null;
  }
  if (!kvEntry?.accessToken) return null;

  // 3. Backfill D1 once so the user is "in the database" from now on.
  const userKey = kvEntry.userId || kvEntry.email || siteId;
  await saveWebflowOAuthToken(db, {
    userKey,
    accessToken: kvEntry.accessToken,
    tokenType: kvEntry.tokenType || 'bearer',
    scope: kvEntry.scope || null,
    authorizedBy:
      kvEntry.userId || kvEntry.email
        ? { user: { id: kvEntry.userId || null, email: kvEntry.email || null } }
        : null,
    sites: [
      {
        id: siteId,
        displayName: siteMeta.displayName || kvEntry.displayName || null,
        shortName: siteMeta.shortName || kvEntry.shortName || null,
      },
    ],
  });

  const migrated = await db
    .prepare(`SELECT * FROM WebflowOAuthSite WHERE siteId = ?1`)
    .bind(siteId)
    .first();
  return migrated?.accessToken ? { ...migrated, source: 'kv-backfill' } : null;
  */
}

/**
 * Invalidate a stored Webflow token for a site after Webflow rejects it (HTTP 401).
 * Removes the D1 WebflowOAuthSite row AND strips the dead accessToken from KV so the
 * next resolve returns null (→ user re-authorizes) instead of re-reading a dead token.
 */
export async function invalidateWebflowOAuthToken(db, kv, siteId) {
  await ensureSchema(db);
  if (!siteId) return;
  try {
    await db.prepare(`DELETE FROM WebflowOAuthSite WHERE siteId = ?1`).bind(siteId).run();
  } catch (_) { /* best-effort */ }
  if (!kv) return;
  try {
    const raw = await kv.get(siteId);
    if (raw) {
      const entry = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (entry && entry.accessToken) {
        delete entry.accessToken;
        await kv.put(siteId, JSON.stringify(entry));
      }
    }
  } catch (_) { /* best-effort */ }
}

