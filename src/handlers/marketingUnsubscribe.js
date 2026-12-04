// src/handlers/marketingUnsubscribe.js — the "Unsubscribe" link in marketing emails.
//
//   GET  /email/unsubscribe?t=<token>   shows a confirm button. A GET never
//                                       unsubscribes: mail scanners open every link.
//   POST /email/unsubscribe?t=<token>   records it (MarketingEmailPref.unsubscribedAt).
//
// Only the marketing sequence (services/marketingSequence.js) checks this. Login
// codes, billing and other account emails are not affected.

import { findPrefByToken, unsubscribeByToken } from '../services/marketingSequence.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function page(title, bodyHtml, status = 200) {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex" />
  <title>${esc(title)} · ConsentBit</title>
</head>
<body style="margin:0;padding:48px 16px;background:#f0f4f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;padding:40px;box-shadow:0 2px 12px rgba(0,0,0,0.06);">
    <h1 style="margin:0 0 14px;color:#111827;font-size:20px;">${esc(title)}</h1>
    ${bodyHtml}
  </div>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
    },
  });
}

const P = 'margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;';

export async function handleMarketingUnsubscribe(request, env, url) {
  const db = env?.CONSENT_WEBAPP;
  const token = url.searchParams.get('t') || '';
  const invalid = () =>
    page('Link not recognised', `<p style="${P}">This unsubscribe link is not valid. Reply to any ConsentBit email and we will remove you by hand.</p>`, 404);

  if (!db) return invalid();

  try {
    if (request.method === 'POST') {
      const email = await unsubscribeByToken(db, token);
      if (!email) return invalid();
      return page(
        'You are unsubscribed',
        `<p style="${P}"><strong style="color:#111827;">${esc(email)}</strong> will not get marketing emails from ConsentBit any more.</p>
         <p style="${P}">Emails about your account, such as login codes and billing, are still sent.</p>`,
      );
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, POST' } });
    }

    const pref = await findPrefByToken(db, token);
    if (!pref) return invalid();
    if (pref.unsubscribedAt ?? pref.unsubscribedat) {
      return page('You are unsubscribed', `<p style="${P}"><strong style="color:#111827;">${esc(pref.email)}</strong> is already unsubscribed from ConsentBit marketing emails.</p>`);
    }
    return page(
      'Unsubscribe from ConsentBit emails?',
      `<p style="${P}">Stop marketing emails to <strong style="color:#111827;">${esc(pref.email)}</strong>. Emails about your account, such as login codes and billing, are still sent.</p>
       <form method="POST" action="/email/unsubscribe?t=${encodeURIComponent(token)}">
         <button type="submit" style="background:#007AFF;color:#ffffff;border:0;font-size:15px;font-weight:600;padding:14px 32px;border-radius:8px;cursor:pointer;">Unsubscribe</button>
       </form>`,
    );
  } catch (err) {
    console.warn('[MarketingUnsubscribe] failed:', err?.message || err);
    return page('Something went wrong', `<p style="${P}">Please try again in a minute, or reply to any ConsentBit email and we will remove you by hand.</p>`, 500);
  }
}
