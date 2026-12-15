/**
 * src/services/email.js
 *
 * Transactional email service via Brevo (https://app.brevo.com).
 *
 * Required env vars (set in Cloudflare dashboard → Worker → Settings → Variables):
 *   BREVO_API_KEY      — your Brevo API key (v3)
 *   BREVO_FROM_EMAIL   — verified sender address, e.g. hello@consentbit.com
 *   BREVO_FROM_NAME    — sender display name, defaults to "ConsentBit"
 *   WEBAPP_PUBLIC_URL  — production webapp URL, e.g. https://accounts.consentbit.com
 *
 * Three emails are sent automatically:
 *   1. Welcome       — immediately after a new user completes OTP signup
 *   2. Free plan     — after first-setup creates their first site
 *   3. Paid plan     — after Stripe checkout.session.completed is processed
 */

// ---------------------------------------------------------------------------
// Core Brevo HTTP helper
// ---------------------------------------------------------------------------

// The marketing sequence is signed by Zita, so its replies go to that inbox.
function marketingReplyTo(env) {
  return { email: env.MARKETING_REPLY_TO || 'zita@seattlenewmedia.com', name: 'Zita' };
}

// Marketing emails send from their own address (must be a verified Brevo sender).
function marketingSender(env) {
  return { email: env.MARKETING_FROM_EMAIL || 'marketing@consentbit.com', name: env.MARKETING_FROM_NAME || env.BREVO_FROM_NAME || 'ConsentBit' };
}

/**
 * Send a single transactional email via the Brevo v3 API.
 *
 * @param {object} env  Cloudflare Worker env bindings
 * @param {{ to: string, name?: string, subject: string, html: string, text: string }} opts
 */
export async function sendBrevoEmail(env, { to, name, subject, html, text, attachment, replyTo, from }) {
  const apiKey   = env.BREVO_API_KEY;
  const fromEmail = (from && from.email) || env.BREVO_FROM_EMAIL;
  const fromName  = (from && from.name) || env.BREVO_FROM_NAME || 'ConsentBit';

  if (!apiKey)    { console.warn('[Email] BREVO_API_KEY not set — skipping email'); return; }
  if (!fromEmail) { console.warn('[Email] BREVO_FROM_EMAIL not set — skipping email'); return; }

  const payload = {
    sender:      { email: fromEmail, name: fromName },
    // email.consentbit.com has no MX — route replies to the monitored support inbox.
    replyTo:     replyTo || { email: env.BREVO_REPLY_TO || 'web@consentbit.com', name: fromName },
    to:          [{ email: to, name: name || to }],
    subject,
    htmlContent: html,
    textContent: text,
  };

  // Optional attachments. Brevo accepts either { url, name } (Brevo fetches the file)
  // or { content: <base64>, name }. We use the url form for the PDF report.
  if (Array.isArray(attachment) && attachment.length) {
    payload.attachment = attachment;
  }

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method:  'POST',
    headers: {
      'content-type': 'application/json',
      'api-key':       apiKey,
      accept:          'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.error('[Email] Brevo send failed', { status: res.status, to, subject, snippet: body.slice(0, 300) });
    return false;
  }
  return true; // existing callers ignore this; the EOY code email uses it to retry from the default sender
}

// ---------------------------------------------------------------------------
// Temporary per-customer mute (billing / plan / scan-limit emails only)
// ---------------------------------------------------------------------------

// Recipients that must not get billing, plan or scan-limit emails. Entries are
// full addresses or "@domain" for a whole company. Login codes, verify links and
// team emails are NOT muted — those don't check this list.
// Platan Hotels (2026-10-03): 15 sites moved to manual Stripe subscriptions —
// remove the entry when they want emails again.
const MUTED_EMAIL_RECIPIENTS = [
  '@platanhotels.pl',
];

export function isEmailMuted(to) {
  const addr = String(to || '').trim().toLowerCase();
  if (!addr) return false;
  return MUTED_EMAIL_RECIPIENTS.some(m => (m.startsWith('@') ? addr.endsWith(m) : addr === m));
}

function skipMuted(kind, to) {
  if (!isEmailMuted(to)) return false;
  console.log(`[Email] ${kind} skipped — recipient is muted`, { to });
  return true;
}

// ---------------------------------------------------------------------------
// Shared layout wrapper
// ---------------------------------------------------------------------------

function layout(preheader, bodyHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ConsentBit</title>
</head>
<body style="margin:0;padding:0;background:#f0f4f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <!-- preheader text (hidden in body, shown in inbox preview) -->
  <span style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${preheader}</span>

  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f0f4f8;padding:40px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" style="max-width:600px;" cellpadding="0" cellspacing="0">

          <!-- Card -->
          <tr>
            <td style="background:#ffffff;border-radius:16px;padding:40px 40px 32px;box-shadow:0 2px 12px rgba(0,0,0,0.06);">
              ${bodyHtml}
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td align="center" style="padding:24px 0 8px;">
              <p style="margin:0;color:#9ca3af;font-size:12px;line-height:1.6;">
                ConsentBit · Cookie Consent Management<br/>
                You're receiving this because you signed up at consentbit.com.<br/>
                <a href="https://consentbit.com" style="color:#9ca3af;text-decoration:none;">Visit website</a>
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// Shared button style
const BTN = 'display:inline-block;background:#007AFF;color:#ffffff;text-decoration:none;font-size:15px;font-weight:600;padding:14px 32px;border-radius:8px;';

// Divider
const HR = '<div style="border:none;border-top:1px solid #e5e7eb;margin:28px 0;"></div>';

// ---------------------------------------------------------------------------
// 1. Welcome email — sent on successful OTP signup
// ---------------------------------------------------------------------------

/**
 * @param {object} env
 * @param {ExecutionContext|null} ctx   Pass Worker ctx so email fires in background
 * @param {{ to: string, name: string }} opts
 */
export function sendWelcomeEmail(env, ctx, { to, name }) {
  const displayName = name || 'there';
  const dashboardUrl = (env.WEBAPP_PUBLIC_URL || 'https://accounts.consentbit.com').replace(/\/$/, '') + '/dashboard';

  const subject = `Welcome to ConsentBit, ${name || 'there'}!`;

  const html = layout(
    `Welcome to ConsentBit. Your account is ready — let's get you set up.`,
    `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi ${displayName},</p>
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
      Welcome to ConsentBit; we're excited to have you onboard.
    </p>
    <p style="margin:0 0 20px;color:#6b7280;font-size:15px;line-height:1.6;">
      Your account has been successfully created, and you're just a few quick steps away from making your website compliant and ready to go.
    </p>

    ${HR}

    <p style="margin:0 0 12px;color:#111827;font-size:15px;font-weight:600;">Getting started is simple:</p>

    <ul style="margin:0 0 22px;padding-left:18px;color:#374151;font-size:14px;line-height:1.7;">
      <li>Add your website domain</li>
      <li>Choose a plan; you can start with our Free Plan</li>
      <li>Copy and paste a single script into your website</li>
    </ul>

    <p style="margin:0 0 22px;color:#6b7280;font-size:14px;line-height:1.6;">
      That's it — your cookie consent banner can be live within minutes.
    </p>

    <a href="${dashboardUrl}" style="${BTN}">Go to Your Dashboard →</a>

    ${HR}

    <p style="margin:0;color:#9ca3af;font-size:13px;line-height:1.6;">
      If you have any questions or need assistance along the way, feel free to reply to this email. We're here to help.
    </p>
    `
  );

  const text = `Hi ${displayName},

Welcome to ConsentBit; we're excited to have you onboard.

Your account has been successfully created, and you're just a few quick steps away from making your website compliant and ready to go.

Getting started is simple:
- Add your website domain
- Choose a plan; you can start with our Free Plan
- Copy and paste a single script into your website

That's it — your cookie consent banner can be live within minutes.

Go to Your Dashboard: ${dashboardUrl}

If you have any questions or need assistance along the way, feel free to reply to this email. We're here to help.

Best regards,
ConsentBit Team
`;

  const send = sendBrevoEmail(env, { to, name, subject, html, text })
    .catch(e => console.error('[Email] sendWelcomeEmail failed:', e?.message));

  if (ctx?.waitUntil) ctx.waitUntil(send);
}

// ---------------------------------------------------------------------------
// 1b. Framer "you're live" email — first publish of a paid Framer site
//     (handlers/framerPublished.js). Same copy framer.consentbit.com /banner/save-2 sent.
// ---------------------------------------------------------------------------

/**
 * @param {object} env
 * @param {ExecutionContext|null} ctx
 * @param {{ to: string, name: string }} opts
 */
export function sendFramerLiveEmail(env, ctx, { to, name }) {
  if (skipMuted('sendFramerLiveEmail', to)) return;
  const displayName = name || 'there';
  const subject = 'Welcome to ConsentBit 🎉';

  const html = layout(
    `ConsentBit is installed on your live domain.`,
    `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi ${displayName},</p>
    <p style="margin:0 0 14px;color:#6b7280;font-size:15px;line-height:1.6;">
      Great news! We noticed you've successfully installed <b>ConsentBit</b> on your live domain.
    </p>
    <p style="margin:0 0 20px;color:#6b7280;font-size:15px;line-height:1.6;">
      Your site is now compliant and has a reliable consent management solution in place.
    </p>

    ${HR}

    <p style="margin:0 0 12px;color:#111827;font-size:15px;font-weight:600;">Here's how to make the most of your setup:</p>
    <ul style="margin:0 0 22px;padding-left:18px;color:#374151;font-size:14px;line-height:1.7;">
      <li><b>Customize your banner</b>: adjust styling, text, and preferences to match your brand.</li>
      <li><b>Track consent analytics</b>: monitor opt-ins and user preferences for insights.</li>
      <li><b>Stay compliant</b>: GDPR, CCPA, and other privacy standards are covered.</li>
    </ul>

    ${HR}

    <p style="margin:0;color:#9ca3af;font-size:13px;line-height:1.6;">
      Thank you for trusting ConsentBit to keep your website compliant and user-friendly.
    </p>
    `
  );

  const text = `Hi ${displayName},

Great news! We noticed you've successfully installed ConsentBit on your live domain.

Your site is now compliant and has a reliable consent management solution in place.

Here's how to make the most of your setup:
- Customize your banner: adjust styling, text, and preferences to match your brand.
- Track consent analytics: monitor opt-ins and user preferences for insights.
- Stay compliant: GDPR, CCPA, and other privacy standards are covered.

Thank you for trusting ConsentBit to keep your website compliant and user-friendly.

Best regards,
ConsentBit Team
`;

  const send = sendBrevoEmail(env, { to, name, subject, html, text })
    .catch(e => console.error('[Email] sendFramerLiveEmail failed:', e?.message));

  if (ctx?.waitUntil) ctx.waitUntil(send);
}

// ---------------------------------------------------------------------------
// 2. Free plan email — sent after first-setup creates the site
// ---------------------------------------------------------------------------

/**
 * @param {object} env
 * @param {ExecutionContext|null} ctx
 * @param {{ to: string, name: string, domain: string, scriptUrl: string }} opts
 */
export function sendFreePlanEmail(env, ctx, { to, name, domain, scriptUrl }) {
  if (skipMuted('sendFreePlanEmail', to)) return;
  const displayName  = name || 'there';
  const displayDomain = domain || 'your website';
  const dashboardUrl  = (env.WEBAPP_PUBLIC_URL || 'https://accounts.consentbit.com').replace(/\/$/, '') + '/dashboard';
  // Break the "://" and "." patterns with empty <span>s so email clients
  // (Gmail/Apple Mail/Outlook) stop auto-linking the URL. The spans render
  // as nothing and contribute no characters when the text is selected/copied,
  // so the user gets a clean, selectable snippet instead of a link that
  // navigates to the raw .js file.
  const noAutoLink = (url) =>
    String(url)
      .replace('://', ':<span></span>//')
      .replace(/\.(?=[a-z]{2,})/gi, '<span></span>.');
  const snippet = scriptUrl
    ? `&lt;script id="consentbit" src="${noAutoLink(scriptUrl)}" async&gt;&lt;/script&gt;`
    : '&lt;script id="consentbit" src="YOUR_SCRIPT_URL" async&gt;&lt;/script&gt;';

  const subject = `Your site is ready: ${displayDomain}`;

  const html = layout(
    `Your site is ready on the ConsentBit Free Plan.`,
    `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi ${displayName},</p>
    <p style="margin:0 0 20px;color:#6b7280;font-size:15px;line-height:1.6;">
      Good news; your website, <strong style="color:#111827;">${displayDomain}</strong>, has been successfully set up on the ConsentBit Free Plan.
    </p>
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
      To activate your cookie consent banner, simply copy and paste the script below into the
      <code style="font-size:13px;background:#f3f4f6;padding:2px 6px;border-radius:4px;">&lt;head&gt;</code> section of your website:
    </p>

    ${HR}

    <p style="margin:0 0 10px;color:#111827;font-size:14px;font-weight:600;">Installation script</p>
    <div style="background:#f3f4f6;border-radius:8px;padding:16px 20px;margin-bottom:24px;overflow:hidden;border:1px solid #e5e7eb;">
      <code style="color:#374151;font-size:13px;font-family:'Courier New',Courier,monospace;line-height:1.6;word-break:break-all;">
        &lt;!-- ConsentBit --&gt;<br/>
        ${snippet}
      </code>
    </div>

    ${HR}

    <p style="margin:0 0 10px;color:#111827;font-size:14px;font-weight:700;">Your Free Plan includes:</p>
    <ul style="margin:0 0 18px;padding-left:18px;color:#374151;font-size:14px;line-height:1.7;">
      <li>1 domain</li>
      <li>7,500 page views per month</li>
      <li>100 cookie scans</li>
      <li>GDPR &amp; CCPA compliance support</li>
    </ul>

    <p style="margin:0 0 22px;color:#6b7280;font-size:14px;line-height:1.6;">
      As your website grows, you can upgrade your plan anytime to unlock additional features and higher limits.
    </p>

    <a href="${dashboardUrl}" style="${BTN}">Go to Dashboard →</a>

    ${HR}

    <p style="margin:0;color:#9ca3af;font-size:13px;line-height:1.6;">
      If you need any help with setup or installation, simply reply to this email and our team will be happy to assist.
    </p>
    <p style="margin:18px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">Best regards,<br/>ConsentBit Team</p>
    `
  );

  const text = `Hi ${displayName},

Good news; your website, ${displayDomain}, has been successfully set up on the ConsentBit Free Plan.

To activate your cookie consent banner, simply copy and paste the script below into the <head> section of your website:

<!-- ConsentBit -->
<script id="consentbit" src="${scriptUrl || 'YOUR_SCRIPT_URL'}" async></script>

Your Free Plan includes:
- 1 domain
- 7,500 page views per month
- 100 cookie scans
- GDPR & CCPA compliance support

As your website grows, you can upgrade your plan anytime to unlock additional features and higher limits.

Go to Dashboard: ${dashboardUrl}

If you need any help with setup or installation, simply reply to this email and our team will be happy to assist.

Best regards,
ConsentBit Team
`;

  const send = sendBrevoEmail(env, { to, name, subject, html, text })
    .catch(e => console.error('[Email] sendFreePlanEmail failed:', e?.message));

  if (ctx?.waitUntil) ctx.waitUntil(send);
}

// ---------------------------------------------------------------------------
// 3. Paid plan email — sent after Stripe checkout.session.completed
// ---------------------------------------------------------------------------

/**
 * @param {object} env
 * @param {ExecutionContext|null} ctx
 * @param {{
 *   to: string, name: string, domain: string, planName: string,
 *   invoice?: { invoiceNumber, invoiceUrl, invoicePdf, amountPaid, currency, date, interval } | null
 * }} opts
 */
export function sendPaidPlanEmail(env, ctx, { to, name, domain, planName, invoice = null, variant = 'default' }) {
  if (skipMuted('sendPaidPlanEmail', to)) return;
  const displayName   = name || 'there';
  const displayDomain = domain || 'your website';
  const displayPlan   = planName || 'Basic';
  const dashboardUrl  = (env.WEBAPP_PUBLIC_URL || 'https://accounts.consentbit.com').replace(/\/$/, '') + '/dashboard';
  const loginEmail    = to || 'your email';
  const isTcf         = variant === 'tcf';


  // Invoice section HTML
  const invoiceHtml = invoice ? `
    ${HR}
    <p style="margin:0 0 12px;color:#111827;font-size:14px;font-weight:700;">Invoice Details</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
           style="background:#f9fafb;border-radius:8px;padding:16px 20px;margin-bottom:20px;border:1px solid #e5e7eb;">
      <tr>
        <td style="padding:6px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            ${invoice.invoiceNumber ? `<tr><td style="color:#6b7280;font-size:13px;width:140px;">Invoice Number</td><td style="color:#111827;font-size:13px;font-weight:600;">${invoice.invoiceNumber}</td></tr>` : ''}
            ${invoice.date         ? `<tr><td style="color:#6b7280;font-size:13px;padding-top:6px;">Billing Date</td><td style="color:#111827;font-size:13px;padding-top:6px;">${invoice.date}</td></tr>` : ''}
            ${invoice.amountPaid   ? `<tr><td style="color:#6b7280;font-size:13px;padding-top:6px;">Amount Paid</td><td style="color:#111827;font-size:13px;font-weight:600;padding-top:6px;">${invoice.currency} ${invoice.amountPaid}</td></tr>` : ''}
            ${invoice.interval     ? `<tr><td style="color:#6b7280;font-size:13px;padding-top:6px;">Billing Cycle</td><td style="color:#111827;font-size:13px;padding-top:6px;text-transform:capitalize;">${invoice.interval}</td></tr>` : ''}
          </table>
        </td>
      </tr>
    </table>
    ${invoice.invoicePdf || invoice.invoiceUrl ? `
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
      <tr>
        ${invoice.invoicePdf    ? `<td style="padding-right:12px;"><a href="${invoice.invoicePdf}" style="${BTN}font-size:14px;padding:10px 22px;" target="_blank">⬇ Download Invoice PDF</a></td>` : ''}
        ${invoice.invoiceUrl    ? `<td><a href="${invoice.invoiceUrl}" style="display:inline-block;background:#f3f4f6;color:#111827;text-decoration:none;font-size:14px;font-weight:600;padding:10px 22px;border-radius:8px;border:1px solid #e5e7eb;" target="_blank">View Invoice Online →</a></td>` : ''}
      </tr>
    </table>` : ''}
  ` : '';

  // Invoice plain text
  const invoiceText = invoice ? `
--- Invoice Details ---
${invoice.invoiceNumber ? `Invoice Number: ${invoice.invoiceNumber}` : ''}
${invoice.date         ? `Billing Date: ${invoice.date}` : ''}
${invoice.amountPaid   ? `Amount Paid: ${invoice.currency} ${invoice.amountPaid}` : ''}
${invoice.interval     ? `Billing Cycle: ${invoice.interval}` : ''}
${invoice.invoicePdf   ? `Download Invoice PDF: ${invoice.invoicePdf}` : ''}
${invoice.invoiceUrl   ? `View Invoice Online: ${invoice.invoiceUrl}` : ''}
` : '';

  // --- IAB/TCF setup variant (Essential/Growth purchased via Webflow/Framer app) ---
  if (isTcf) {
    const subject = `Your ${displayPlan} plan is active — enable your IAB TCF banner`;

    const html = layout(
      `Your ${displayPlan} plan is active. Log in to add your IAB/TCF consent banner.`,
      `
      <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi ${displayName},</p>
      <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
        Thank you for choosing <strong style="color:#111827;">ConsentBit ${displayPlan}</strong> for
        <strong style="color:#111827;">${displayDomain}</strong> — your plan is now active.
      </p>
      <p style="margin:0 0 22px;color:#6b7280;font-size:15px;line-height:1.6;">
        Your plan includes the <strong style="color:#111827;">IAB TCF (Transparency &amp; Consent Framework) banner</strong> —
        the IAB-compliant consent banner required for sites running Google-certified ad partners and TCF vendors.
      </p>

      ${HR}

      <p style="margin:0 0 12px;color:#111827;font-size:15px;font-weight:700;">Enable it from your dashboard</p>
      <p style="margin:0 0 16px;color:#6b7280;font-size:14px;line-height:1.6;">
        The TCF banner is set up in your ConsentBit dashboard (not from the Webflow/Framer app). Here's how:
      </p>
      <ol style="margin:0 0 22px;padding-left:20px;color:#374151;font-size:14px;line-height:1.8;">
        <li>Go to <strong>accounts.consentbit.com</strong> and log in with this email — <strong style="color:#111827;">${loginEmail}</strong>. <span style="color:#9ca3af;">(Your account is already created; just request a login code if it's your first time.)</span></li>
        <li>Open your site, <strong>${displayDomain}</strong>, and go to <strong>Cookie Banner</strong>.</li>
        <li>In the <strong>General</strong> tab, find the <strong>"Support IAB TCF v2.3"</strong> card and turn on <strong>"Enable IAB TCF Support"</strong>.</li>
      </ol>

      <a href="${dashboardUrl}" style="${BTN}">Open Dashboard →</a>

      ${invoiceHtml}

      ${HR}

      <p style="margin:0;color:#6b7280;font-size:14px;line-height:1.6;">
        If you need a hand setting up the TCF banner or choosing vendors, just reply to this email and our team will help you get it live.
      </p>
      <p style="margin:18px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">Best regards,<br/>ConsentBit Team</p>
      `
    );

    const text = `Hi ${displayName},

Thank you for choosing ConsentBit ${displayPlan} for ${displayDomain} — your plan is now active.

Your plan includes the IAB TCF (Transparency & Consent Framework) banner — the IAB-compliant consent banner required for sites running Google-certified ad partners and TCF vendors.

Enable it from your dashboard (not from the Webflow/Framer app):

1. Go to accounts.consentbit.com and log in with this email — ${loginEmail}.
   (Your account is already created; request a login code if it's your first time.)
2. Open your site, ${displayDomain}, and go to Cookie Banner.
3. In the General tab, find the "Support IAB TCF v2.3" card and turn on "Enable IAB TCF Support".

Open your dashboard: ${dashboardUrl}
${invoiceText}
If you need a hand setting up the TCF banner or choosing vendors, just reply to this email and our team will help.

Best regards,
ConsentBit Team
`;

    const send = sendBrevoEmail(env, { to, name, subject, html, text })
      .catch(e => console.error('[Email] sendPaidPlanEmail (tcf) failed:', e?.message));

    if (ctx?.waitUntil) ctx.waitUntil(send);
    return;
  }

  const subject = `You're all set on the ${displayPlan} plan`;

  const html = layout(
    `Your ${displayPlan} plan is active.`,
    `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi ${displayName},</p>
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
      Thank you for choosing ConsentBit.
    </p>
    <p style="margin:0 0 22px;color:#6b7280;font-size:15px;line-height:1.6;">
      Your <strong style="color:#111827;">${displayPlan}</strong> plan has been successfully activated for
      <strong style="color:#111827;">${displayDomain}</strong>, and your account is now ready to use.
    </p>
    <p style="margin:0 0 22px;color:#6b7280;font-size:15px;line-height:1.6;">
      Your plan includes features designed to help you manage cookie consent and compliance efficiently. Available features may vary depending on your selected plan (Basic, Essential, or Growth).
    </p>

    ${invoiceHtml}

    <p style="margin:0;color:#6b7280;font-size:14px;line-height:1.6;">
      If you need any assistance or have questions about your subscription, simply reply to this email and our team will be glad to help.
    </p>
    <p style="margin:18px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">Best regards,<br/>ConsentBit Team</p>
    `
  );

  const text = `Hi ${displayName},

Thank you for choosing ConsentBit.

Your ${displayPlan} plan has been successfully activated for ${displayDomain}, and your account is now ready to use.

Your plan includes features designed to help you manage cookie consent and compliance efficiently. Available features may vary depending on your selected plan (Basic, Essential, or Growth).
${invoiceText}
If you need any assistance or have questions about your subscription, simply reply to this email and our team will be glad to help.

Best regards,
ConsentBit Team
`;

  const send = sendBrevoEmail(env, { to, name, subject, html, text })
    .catch(e => console.error('[Email] sendPaidPlanEmail failed:', e?.message));

  if (ctx?.waitUntil) ctx.waitUntil(send);
}

// ---------------------------------------------------------------------------
// 4. Scan limit reached — sent once per month when scheduled scans are blocked
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 5. Cancellation confirmation — sent immediately when user cancels
// ---------------------------------------------------------------------------

/**
 * @param {object} env
 * @param {ExecutionContext|null} ctx
 * @param {{ to: string, name: string }} opts
 */
export function sendCancellationEmail(env, ctx, { to, name }) {
  if (skipMuted('sendCancellationEmail', to)) return;
  const displayName = name || 'there';

  const subject = `Your ConsentBit Subscription Has Been Cancelled`;

  const html = layout(
    `Your ConsentBit subscription has been cancelled successfully.`,
    `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi ${displayName},</p>
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
      Your ConsentBit subscription has been cancelled successfully.
    </p>
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
      You will retain access to your current plan until the end of your billing period.
    </p>

    ${HR}

    <p style="margin:0 0 18px;color:#6b7280;font-size:14px;line-height:1.6;">
      If you have any feedback or need assistance in the future, feel free to reach out — we're always happy to help.
    </p>
    <p style="margin:0 0 18px;color:#6b7280;font-size:14px;line-height:1.6;">
      Thank you for trying ConsentBit.
    </p>
    <p style="margin:18px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">Best regards,<br/>Team ConsentBit</p>
    `
  );

  const text = `Hi ${displayName},

Your ConsentBit subscription has been cancelled successfully.

You will retain access to your current plan until the end of your billing period.

If you have any feedback or need assistance in the future, feel free to reach out — we're always happy to help.

Thank you for trying ConsentBit.

Best regards,
Team ConsentBit
`;

  const send = sendBrevoEmail(env, { to, name, subject, html, text })
    .catch(e => console.error('[Email] sendCancellationEmail failed:', e?.message));

  if (ctx?.waitUntil) ctx.waitUntil(send);
  // Returned so callers without a ctx (services/lifecycleEmails.js) can await the send.
  return send;
}

// ---------------------------------------------------------------------------
// 6. Payment failure reminders (1 = gentle, 2 = follow-up, 3 = final)
// ---------------------------------------------------------------------------

/**
 * @param {object} env
 * @param {ExecutionContext|null} ctx
 * @param {{ to: string, name: string, updatePaymentUrl?: string, reminderNumber: 1|2|3 }} opts
 */
export function sendPaymentFailureEmail(env, ctx, { to, name, updatePaymentUrl, reminderNumber = 1 }) {
  if (skipMuted('sendPaymentFailureEmail', to)) return;
  const displayName   = name || 'there';
  const billingUrl    = updatePaymentUrl || ((env.WEBAPP_PUBLIC_URL || 'https://accounts.consentbit.com').replace(/\/$/, ''));

  const configs = {
    1: {
      subject: `Action required: Payment failed for your ConsentBit subscription`,
      preheader: `We were unable to process your recent payment. Please update your payment details.`,
      intro: `We were unable to process your recent payment for your ConsentBit subscription.`,
      detail: `This may be due to an expired card or insufficient funds.`,
      body: `Please update your payment details to avoid any interruption in your service.`,
      note: `If you've already updated your payment, you can ignore this message.`,
    },
    2: {
      subject: `Reminder: Your ConsentBit payment is still outstanding`,
      preheader: `Just a quick reminder — your recent payment attempt was unsuccessful.`,
      intro: `Just a quick reminder that your recent payment attempt for your ConsentBit subscription was unsuccessful.`,
      detail: null,
      body: `To ensure uninterrupted access to your services, please update your payment details as soon as possible.`,
      note: `If you need any help, feel free to reach out — we're happy to assist.`,
    },
    3: {
      subject: `Final notice: Update your payment to keep your ConsentBit subscription active`,
      preheader: `Final reminder — please update your payment details to avoid suspension.`,
      intro: `This is a final reminder regarding your failed payment.`,
      detail: `If we're unable to process your payment soon, your ConsentBit subscription may be suspended.`,
      body: `To continue using the service without interruption, please update your payment details immediately.`,
      note: `If you've already resolved this, please ignore this message.`,
    },
  };

  const cfg = configs[reminderNumber] || configs[1];

  const html = layout(
    cfg.preheader,
    `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi ${displayName},</p>
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
      ${cfg.intro}
    </p>
    ${cfg.detail ? `<p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">${cfg.detail}</p>` : ''}
    <p style="margin:0 0 22px;color:#6b7280;font-size:15px;line-height:1.6;">
      ${cfg.body}
    </p>

    <a href="${billingUrl}" style="${BTN}">Update Payment Method →</a>

    ${HR}

    <p style="margin:0;color:#9ca3af;font-size:13px;line-height:1.6;">
      ${cfg.note}
    </p>
    <p style="margin:18px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">Best regards,<br/>Support Team</p>
    `
  );

  const text = `Hi ${displayName},

${cfg.intro}
${cfg.detail ? `\n${cfg.detail}\n` : ''}
${cfg.body}

Update your payment method: ${billingUrl}

${cfg.note}

Best regards,
Support Team
`;

  const send = sendBrevoEmail(env, { to, name, subject: cfg.subject, html, text })
    .catch(e => console.error(`[Email] sendPaymentFailureEmail (reminder ${reminderNumber}) failed:`, e?.message));

  if (ctx?.waitUntil) ctx.waitUntil(send);
}

// ---------------------------------------------------------------------------
// 4. Scan limit reached — sent once per month when scheduled scans are blocked
// ---------------------------------------------------------------------------

/**
 * @param {object} env
 * @param {ExecutionContext|null} ctx
 * @param {{ to: string, name: string, domain: string, scansLimit: number, upgradeUrl?: string }} opts
 */
export function sendScanLimitEmail(env, ctx, { to, name, domain, scansLimit, upgradeUrl }) {
  if (skipMuted('sendScanLimitEmail', to)) return;
  const displayName   = name || 'there';
  const displayDomain = domain || 'your website';
  const billingUrl    = upgradeUrl || ((env.WEBAPP_PUBLIC_URL || 'https://accounts.consentbit.com').replace(/\/$/, ''));

  const subject = `Your scheduled scan was paused; scan limit reached`;

  const html = layout(
    `Your scheduled cookie scan for ${displayDomain} was paused because you've reached your monthly scan limit.`,
    `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi ${displayName},</p>
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
      Your scheduled cookie scan for <strong style="color:#111827;">${displayDomain}</strong> has been paused
      because you've reached the maximum number of scans included in your current plan for this month.
    </p>
    <p style="margin:0 0 22px;color:#6b7280;font-size:15px;line-height:1.6;">
      Don't worry — your scan schedule is still active and will automatically resume at the beginning of next month when your quota resets.
      You can also resume scanning immediately by upgrading your plan.
    </p>

    ${HR}

    <p style="margin:0 0 12px;color:#111827;font-size:14px;font-weight:600;">What you can do next:</p>
    <ul style="margin:0 0 22px;padding-left:18px;color:#374151;font-size:14px;line-height:1.7;">
      <li>Wait until the 1st of next month; your scheduled scans will resume automatically</li>
      <li>Upgrade your plan to unlock additional scans instantly</li>
    </ul>

    <a href="${billingUrl}" style="${BTN}">Upgrade Plan</a>

    ${HR}

    <p style="margin:0;color:#9ca3af;font-size:13px;line-height:1.6;">
      If you have any questions, feel free to reply to this email and our team will be happy to help.
    </p>
    <p style="margin:18px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">Best regards,<br/>ConsentBit Team</p>
    `
  );

  const text = `Hi ${displayName},

Your scheduled cookie scan for ${displayDomain} has been paused because you've reached the maximum number of scans included in your current plan for this month.

Don't worry — your scan schedule is still active and will automatically resume at the beginning of next month when your quota resets. You can also resume scanning immediately by upgrading your plan.

What you can do next:
- Wait until the 1st of next month; your scheduled scans will resume automatically
- Upgrade your plan to unlock additional scans instantly

Upgrade Plan: ${billingUrl}

If you have any questions, feel free to reply to this email and our team will be happy to help.

Best regards,
ConsentBit Team
`;

  const send = sendBrevoEmail(env, { to, name, subject, html, text })
    .catch(e => console.error('[Email] sendScanLimitEmail failed:', e?.message));

  if (ctx?.waitUntil) ctx.waitUntil(send);
}



// ---------------------------------------------------------------------------
// 8. Verify-your-email link — sent after direct password signup
// ---------------------------------------------------------------------------

/**
 * The direct signup path (/api/auth/signup) creates the account without proving the
 * address belongs to whoever registered it. This link is that proof, sent after the
 * fact so signup stays one step; paid checkout stays blocked until it is clicked.
 *
 * @param {object} env
 * @param {ExecutionContext|null} ctx
 * @param {{ to: string, name: string, link: string, ttlHours: number }} opts
 */
export function sendVerifyEmailLink(env, ctx, { to, name, link, ttlHours = 24 }) {
  const displayName = name || 'there';
  const subject = 'Confirm your email address';

  const html = layout(
    'Confirm your email address to finish setting up ConsentBit.',
    `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi ${displayName},</p>
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
      Your ConsentBit account is ready to use. Confirm this is your email address so you
      can upgrade to a paid plan when you need to.
    </p>

    <p style="margin:0 0 24px;">
      <a href="${link}" style="display:inline-block;background:#007aff;color:#ffffff;text-decoration:none;font-size:15px;font-weight:600;padding:12px 22px;border-radius:8px;">Confirm email address</a>
    </p>

    <p style="margin:0 0 18px;color:#6b7280;font-size:14px;line-height:1.6;">
      This link expires in ${ttlHours} hours. If the button does not work, copy this into
      your browser:<br />
      <span style="color:#374151;word-break:break-all;">${link}</span>
    </p>

    ${HR}

    <p style="margin:0;color:#6b7280;font-size:14px;line-height:1.6;">
      If you did not create a ConsentBit account, you can ignore this email — and we would
      recommend securing the account at this address, since someone used it to sign up.
    </p>
    `,
  );

  const text = `Hi ${displayName},\n\nYour ConsentBit account is ready. Confirm your email address so you can upgrade to a paid plan when you need to:\n\n${link}\n\nThis link expires in ${ttlHours} hours.\n\nIf you did not create a ConsentBit account, you can ignore this email.\n\nBest regards,\nConsentBit Team\n`;

  const send = sendBrevoEmail(env, { to, name, subject, html, text })
    .catch(e => console.error('[Email] sendVerifyEmailLink failed:', e?.message));

  if (ctx?.waitUntil) ctx.waitUntil(send);
  return send;
}

// ---------------------------------------------------------------------------
// Team invite — someone was invited to help manage sites on another account
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * @param {object} env
 * @param {ExecutionContext|null} ctx
 * @param {{ to: string, inviterName: string, inviterEmail: string, role: string,
 *           siteLabels: string[], link: string, ttlDays: number }} opts
 */
export function sendTeamInviteEmail(env, ctx, { to, inviterName, inviterEmail, role, siteLabels = [], link, ttlDays = 7 }) {
  const inviter = inviterName || inviterEmail || 'A ConsentBit user';
  const roleLabel = role === 'admin' ? 'Admin' : 'Member';
  const subject = `${inviter} invited you to ConsentBit`;
  const siteList = siteLabels.length
    ? siteLabels.map((s) => `<li style="margin:0 0 4px;">${escapeHtml(s)}</li>`).join('')
    : '';

  const html = layout(
    `${escapeHtml(inviter)} invited you to manage cookie consent as ${roleLabel}.`,
    `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi,</p>
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
      <strong style="color:#111827;">${escapeHtml(inviter)}</strong>${inviterEmail && inviterName ? ` (${escapeHtml(inviterEmail)})` : ''}
      invited you to join their ConsentBit team as <strong style="color:#111827;">${roleLabel}</strong>.
    </p>

    ${siteList ? `
    <div style="background:#f3f4f6;border:1px solid #e5e7eb;border-radius:10px;padding:14px 18px;margin:0 0 22px;">
      <p style="margin:0 0 8px;color:#111827;font-size:14px;font-weight:600;">You'll have access to</p>
      <ul style="margin:0;padding:0 0 0 18px;color:#374151;font-size:14px;line-height:1.5;">${siteList}</ul>
    </div>` : ''}

    <p style="margin:0 0 24px;">
      <a href="${link}" style="${BTN}">Accept invitation</a>
    </p>

    <p style="margin:0 0 18px;color:#6b7280;font-size:14px;line-height:1.6;">
      Sign in or create a free account with <strong style="color:#374151;">${escapeHtml(to)}</strong> to accept.
      This link expires in ${ttlDays} days. If the button does not work, copy this into your browser:<br />
      <span style="color:#374151;word-break:break-all;">${link}</span>
    </p>

    ${HR}

    <p style="margin:0;color:#6b7280;font-size:14px;line-height:1.6;">
      Not expecting this? You can ignore this email — nothing happens unless you accept.
    </p>
    `,
  );

  const text = `Hi,\n\n${inviter}${inviterEmail && inviterName ? ` (${inviterEmail})` : ''} invited you to join their ConsentBit team as ${roleLabel}.\n\n${siteLabels.length ? `You'll have access to:\n${siteLabels.map((s) => `- ${s}`).join('\n')}\n\n` : ''}Accept the invitation (sign in or create an account with ${to}):\n${link}\n\nThis link expires in ${ttlDays} days.\n\nNot expecting this? You can ignore this email.\n\nConsentBit Team\n`;

  const send = sendBrevoEmail(env, { to, subject, html, text })
    .catch(e => console.error('[Email] sendTeamInviteEmail failed:', e?.message));

  if (ctx?.waitUntil) ctx.waitUntil(send);
  return send;
}

/**
 * Tells the account owner and the site's Admins that the team changed.
 *   event: 'invited'  — actorName/actorEmail invited memberEmail
 *          'accepted' — memberEmail accepted their invitation
 * @param {object} env
 * @param {ExecutionContext|null} ctx
 * @param {{ to: string, name?: string, event: 'invited'|'accepted', memberEmail: string,
 *           role: string, siteLabels: string[], actorName?: string, actorEmail?: string,
 *           teamUrl: string }} opts
 */
export function sendTeamActivityEmail(env, ctx, { to, name, event, memberEmail, role, siteLabels = [], actorName, actorEmail, teamUrl }) {
  const roleLabel = role === 'admin' ? 'Admin' : 'Member';
  const actor = actorName || actorEmail || 'A team admin';
  const accepted = event === 'accepted';
  const subject = accepted
    ? `${memberEmail} joined your ConsentBit team`
    : `${memberEmail} was invited to your ConsentBit team`;
  const headline = accepted
    ? `<strong style="color:#111827;">${escapeHtml(memberEmail)}</strong> accepted the invitation and joined as <strong style="color:#111827;">${roleLabel}</strong>.`
    : `<strong style="color:#111827;">${escapeHtml(actor)}</strong> invited <strong style="color:#111827;">${escapeHtml(memberEmail)}</strong> as <strong style="color:#111827;">${roleLabel}</strong>.`;
  const siteList = siteLabels.map((s) => `<li style="margin:0 0 4px;">${escapeHtml(s)}</li>`).join('');

  const html = layout(
    accepted ? `${escapeHtml(memberEmail)} joined your team.` : `${escapeHtml(memberEmail)} was invited to your team.`,
    `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi${name ? ` ${escapeHtml(name)}` : ''},</p>
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">${headline}</p>

    ${siteList ? `
    <div style="background:#f3f4f6;border:1px solid #e5e7eb;border-radius:10px;padding:14px 18px;margin:0 0 22px;">
      <p style="margin:0 0 8px;color:#111827;font-size:14px;font-weight:600;">Sites</p>
      <ul style="margin:0;padding:0 0 0 18px;color:#374151;font-size:14px;line-height:1.5;">${siteList}</ul>
    </div>` : ''}

    <p style="margin:0 0 24px;">
      <a href="${teamUrl}" style="${BTN}">View team</a>
    </p>

    ${HR}

    <p style="margin:0;color:#6b7280;font-size:14px;line-height:1.6;">
      You're receiving this because you're the account owner or an Admin of ${siteLabels.length === 1 ? 'this site' : 'these sites'}.
    </p>
    `,
  );

  const text = `Hi${name ? ` ${name}` : ''},\n\n${accepted
    ? `${memberEmail} accepted the invitation and joined as ${roleLabel}.`
    : `${actor} invited ${memberEmail} as ${roleLabel}.`}\n\n${siteLabels.length ? `Sites:\n${siteLabels.map((s) => `- ${s}`).join('\n')}\n\n` : ''}View team: ${teamUrl}\n\nConsentBit Team\n`;

  const send = sendBrevoEmail(env, { to, subject, html, text })
    .catch(e => console.error('[Email] sendTeamActivityEmail failed:', e?.message));

  if (ctx?.waitUntil) ctx.waitUntil(send);
  return send;
}

// ---------------------------------------------------------------------------
// Consent-record retention reminder (services/retentionReminders.js)
// ---------------------------------------------------------------------------

function formatEmailDate(ymd) {
  const d = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(ymd || '');
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/**
 * kind 'free': records are about to pass 3 months and be HIDDEN (kept up to 12 months).
 * kind 'paid': records are about to pass 12 months (CCPA 24) and be REMOVED by the sweep.
 * Dates are 'YYYY-MM-DD'. Free: date = first day hidden, from/to = createdAt range.
 * Paid: date = sweep day, cutoff = records collected before this are removed.
 *
 * @param {object} env
 * @param {ExecutionContext|null} ctx
 * @param {{ to: string, name?: string, domain: string, kind: 'free'|'paid', count: number,
 *           date: string, from?: string, until?: string, cutoff?: string }} opts
 */
export function sendRetentionReminderEmail(env, ctx, { to, name, domain, kind, count, date, from, until, cutoff }) {
  if (skipMuted('sendRetentionReminderEmail', to)) return;
  const displayName   = escapeHtml(name || 'there');
  const displayDomain = escapeHtml(domain || 'your website');
  const webappUrl     = (env.WEBAPP_PUBLIC_URL || 'https://accounts.consentbit.com').replace(/\/$/, '');
  const n             = Number(count) || 0;
  const records       = `${n.toLocaleString('en-US')} consent record${n === 1 ? '' : 's'}`;
  const onDate        = formatEmailDate(date);
  const P  = 'margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;';
  const ST = 'color:#111827;';
  const downloadHow = 'Dashboard → Consent Logs → choose the month → Download';

  let subject, preheader, bodyHtml, bodyText;
  if (kind === 'free') {
    const fromDate = formatEmailDate(from);
    const toDate   = formatEmailDate(until);
    subject   = `Consent records for ${domain || 'your website'} will be hidden from ${onDate}`;
    preheader = `${records} for ${domain || 'your website'} will pass the Free plan's 3-month limit from ${onDate}.`;
    bodyHtml = `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi ${displayName},</p>
    <p style="${P}">
      Your site <strong style="${ST}">${displayDomain}</strong> is on the ConsentBit Free plan, which shows
      consent records from the last 3 months.
    </p>
    <p style="${P}">
      From <strong style="${ST}">${onDate}</strong>, <strong style="${ST}">${records}</strong> collected between
      ${fromDate} and ${toDate} will be older than 3 months and will no longer be visible in your dashboard.
    </p>
    <p style="margin:0 0 22px;color:#111827;font-size:15px;line-height:1.6;font-weight:600;">
      Upgrade to a Pro plan to keep your consent records for 12 months
      (24 months for US privacy-law records).
    </p>
    <a href="${webappUrl}/dashboard" style="${BTN}">Upgrade plan →</a>
    ${HR}
    <p style="margin:0;color:#6b7280;font-size:14px;line-height:1.6;">
      Need a copy? Download these records before ${onDate}: ${downloadHow}.
    </p>`;
    bodyText = `Your site ${domain || 'your website'} is on the ConsentBit Free plan, which shows consent records from the last 3 months.

From ${onDate}, ${records} collected between ${fromDate} and ${toDate} will be older than 3 months and will no longer be visible in your dashboard.

Upgrade to a Pro plan to keep your consent records for 12 months (24 months for US privacy-law records).

Upgrade plan: ${webappUrl}/dashboard

Need a copy? Download these records before ${onDate}: ${downloadHow}.`;
  } else {
    const cutoffDate = formatEmailDate(cutoff);
    subject   = `Consent records for ${domain || 'your website'} reach the end of their retention period on ${onDate}`;
    preheader = `${records} for ${domain || 'your website'} will be removed on ${onDate}. Download a copy before then.`;
    bodyHtml = `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi ${displayName},</p>
    <p style="${P}">
      ConsentBit keeps consent records for 12 months (24 months for records collected under US privacy laws).
    </p>
    <p style="${P}">
      On <strong style="${ST}">${onDate}</strong>, <strong style="${ST}">${records}</strong> for
      <strong style="${ST}">${displayDomain}</strong> collected before ${cutoffDate} will be removed from your account.
    </p>
    <p style="${P}">
      If you need them for your own records or for an audit, <strong style="${ST}">download and keep a copy
      before ${onDate}</strong>: ${downloadHow}.
    </p>
    ${HR}
    <p style="margin:0;color:#6b7280;font-size:14px;line-height:1.6;">
      After ${onDate}, these records will no longer be available in your dashboard.
    </p>`;
    bodyText = `ConsentBit keeps consent records for 12 months (24 months for records collected under US privacy laws).

On ${onDate}, ${records} for ${domain || 'your website'} collected before ${cutoffDate} will be removed from your account.

If you need them for your own records or for an audit, download and keep a copy before ${onDate}: ${downloadHow}.

After ${onDate}, these records will no longer be available in your dashboard.`;
  }

  const html = layout(preheader, `${bodyHtml}
    <p style="margin:18px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">Best regards,<br/>ConsentBit Team</p>`);
  const text = `Hi ${name || 'there'},\n\n${bodyText}\n\nBest regards,\nConsentBit Team\n`;

  const send = sendBrevoEmail(env, { to, name, subject, html, text })
    .catch(e => console.error('[Email] sendRetentionReminderEmail failed:', e?.message));

  if (ctx?.waitUntil) ctx.waitUntil(send);
  return send;
}


// ── New-tracker alert (services/newTrackerAlerts.js) ─────────────────────────
// Sent after a scheduled scan finds cookies or scripts that were not in the previous scan.
function escHtml(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function sendNewTrackerEmail(env, ctx, { to, name, domain, alert, dashboardUrl }) {
  if (skipMuted('sendNewTrackerEmail', to)) return;
  const displayName = name || 'there';
  const displayDomain = domain || 'your website';
  const cookies = alert?.cookies || [];
  const scripts = alert?.scripts || [];
  const cookieCount = alert?.cookieCount ?? cookies.length;
  const scriptCount = alert?.scriptCount ?? scripts.length;
  const parts = [];
  if (cookieCount) parts.push(`${cookieCount} new cookie${cookieCount === 1 ? '' : 's'}`);
  if (scriptCount) parts.push(`${scriptCount} new tracking script${scriptCount === 1 ? '' : 's'}`);
  const what = parts.join(' and ');

  const subject = `New tracker found on ${displayDomain}`;
  const cookieRows = cookies
    .map((c) => `<li><code style="font-size:13px;">${escHtml(c.name)}</code>${c.domain ? ` on ${escHtml(c.domain)}` : ''} — ${escHtml(c.category)}${c.provider ? ` (${escHtml(c.provider)})` : ''}</li>`)
    .join('');
  const scriptRows = scripts.map((s) => `<li style="word-break:break-all;">${escHtml(s.url)} — ${escHtml(s.category)}</li>`).join('');
  const more = (count, shown) => (count > shown ? `<li>…and ${count - shown} more</li>` : '');

  const html = layout(
    `Our scheduled scan of ${displayDomain} found ${what} that were not there last time.`,
    `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi ${escHtml(displayName)},</p>
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
      Our scheduled scan of <strong style="color:#111827;">${escHtml(displayDomain)}</strong> found ${what} that were not there in the previous scan.
      New trackers usually come from a plugin, a tag added in Google Tag Manager, or an embed such as a video or chat widget.
    </p>
    ${cookieCount ? `<p style="margin:0 0 6px;color:#111827;font-size:14px;font-weight:600;">New cookies</p><ul style="margin:0 0 18px;padding-left:18px;color:#374151;font-size:14px;line-height:1.7;">${cookieRows}${more(cookieCount, cookies.length)}</ul>` : ''}
    ${scriptCount ? `<p style="margin:0 0 6px;color:#111827;font-size:14px;font-weight:600;">New tracking scripts</p><ul style="margin:0 0 18px;padding-left:18px;color:#374151;font-size:14px;line-height:1.7;">${scriptRows}${more(scriptCount, scripts.length)}</ul>` : ''}

    ${HR}

    <p style="margin:0 0 12px;color:#111827;font-size:14px;font-weight:600;">What to do</p>
    <ul style="margin:0 0 22px;padding-left:18px;color:#374151;font-size:14px;line-height:1.7;">
      <li>Open the scan and check the category of each new item. Fix it if the automatic category is wrong.</li>
      <li>Make sure any new tracking script is blocked until the visitor consents.</li>
      <li>If you did not add it, find out which tool or plugin did.</li>
    </ul>

    <a href="${escHtml(dashboardUrl)}" style="${BTN}">Open the scan</a>

    ${HR}

    <p style="margin:0;color:#9ca3af;font-size:13px;line-height:1.6;">
      You get this email because a scheduled scan is set up for this site. Remove the schedule in the Scan tab to stop these alerts.
    </p>
    <p style="margin:18px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">Best regards,<br/>ConsentBit Team</p>
    `
  );

  const text = `Hi ${displayName},

Our scheduled scan of ${displayDomain} found ${what} that were not there in the previous scan.
${cookieCount ? `
New cookies:
${cookies.map((c) => `- ${c.name}${c.domain ? ` on ${c.domain}` : ''} (${c.category}${c.provider ? `, ${c.provider}` : ''})`).join('\n')}${cookieCount > cookies.length ? `\n- ...and ${cookieCount - cookies.length} more` : ''}
` : ''}${scriptCount ? `
New tracking scripts:
${scripts.map((s) => `- ${s.url} (${s.category})`).join('\n')}${scriptCount > scripts.length ? `\n- ...and ${scriptCount - scripts.length} more` : ''}
` : ''}
What to do:
- Open the scan and check the category of each new item.
- Make sure any new tracking script is blocked until the visitor consents.
- If you did not add it, find out which tool or plugin did.

Open the scan: ${dashboardUrl}

You get this email because a scheduled scan is set up for this site. Remove the schedule in the Scan tab to stop these alerts.

Best regards,
ConsentBit Team
`;

  const send = sendBrevoEmail(env, { to, name, subject, html, text })
    .catch((e) => console.error('[Email] sendNewTrackerEmail failed:', e?.message));
  if (ctx?.waitUntil) ctx.waitUntil(send);
  return send;
}


// ── Script removed (services/lifecycleEmails.js) ─────────────────────────────
// Sent once per site when the daily check after a plan has ended finds the page
// loading WITHOUT the ConsentBit script.
//
// Sequence 5, first email (docs/marketing email.txt). unsubscribeUrl is optional.
export function sendScriptRemovedEmail(env, ctx, { to, name, domain, unsubscribeUrl }) {
  if (skipMuted('sendScriptRemovedEmail', to)) return;
  const displayName = name || 'there';

  const subject = "I'm Curious to know, What Changed?";

  const unsubscribeHtml = unsubscribeUrl
    ? `<p style="margin:20px 0 0;color:#9ca3af;font-size:12px;">
         <a href="${escHtml(unsubscribeUrl)}" style="color:#9ca3af;">Unsubscribe</a>
       </p>`
    : '';
  const P = 'margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;';

  const html = layout(
    'A one-line reply is enough: what made you remove ConsentBit?',
    `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hey ${escHtml(displayName)},</p>
    <p style="${P}">I noticed that you removed ConsentBit from ${domain ? `<strong style="color:#111827;">${escHtml(domain)}</strong>` : 'your website'}.</p>
    <p style="${P}">Before we try to win you back, I'd genuinely like to understand where we lacked.</p>
    <p style="margin:0 0 8px;color:#6b7280;font-size:15px;line-height:1.6;">Was the cause of your cancellation:</p>
    <ul style="margin:0 0 18px;padding-left:20px;color:#6b7280;font-size:15px;line-height:1.8;">
      <li>Performance?</li>
      <li>Setup?</li>
      <li>Missing functionality?</li>
      <li>Did you face errors?</li>
      <li>You no longer needed a CMP infrastructure?</li>
    </ul>
    <p style="${P}">A one-line reply is enough. Tell me what happened by simply responding to this email.</p>
    <p style="${P}">Your feedback will directly help us improve ConsentBit, and maybe personalise a solution for you?</p>
    <p style="margin:18px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">Best Regards,<br/>Zita,<br/>Team ConsentBit</p>
    ${unsubscribeHtml}
    `
  );

  const text = `Hey ${displayName},

I noticed that you removed ConsentBit from ${domain || 'your website'}.

Before we try to win you back, I'd genuinely like to understand where we lacked.

Was the cause of your cancellation:
- Performance?
- Setup?
- Missing functionality?
- Did you face errors?
- You no longer needed a CMP infrastructure?

A one-line reply is enough. Tell me what happened by simply responding to this email.

Your feedback will directly help us improve ConsentBit, and maybe personalise a solution for you?

Best Regards,
Zita,
Team ConsentBit
${unsubscribeUrl ? `\nUnsubscribe: ${unsubscribeUrl}` : ''}`;

  const send = sendBrevoEmail(env, { replyTo: marketingReplyTo(env), from: marketingSender(env), to, name, subject, html, text })
    .catch((e) => console.error('[Email] sendScriptRemovedEmail failed:', e?.message));
  if (ctx?.waitUntil) ctx.waitUntil(send);
  return send;
}

/**
 * Sequence 5, second email: 20-30 days after the script-removed email
 * (services/marketingSequence.js decides who gets it).
 *
 * @param {object} env
 * @param {ExecutionContext|null} ctx
 * @param {{ to: string, name?: string, unsubscribeUrl?: string }} opts
 */
export function sendWinbackEmail(env, ctx, { to, name, unsubscribeUrl }) {
  const displayName = name || 'there';
  const comeBackUrl = (env.WEBAPP_PUBLIC_URL || 'https://accounts.consentbit.com').replace(/\/$/, '') + '/dashboard';
  const subject = "Let's give ConsentBit another try?";

  const unsubscribeHtml = unsubscribeUrl
    ? `<p style="margin:20px 0 0;color:#9ca3af;font-size:12px;">
         <a href="${escapeHtml(unsubscribeUrl)}" style="color:#9ca3af;">Unsubscribe</a>
       </p>`
    : '';
  const P = 'margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;';

  const html = layout(
    'Checking in, and what is new at ConsentBit.',
    `
    <p style="margin:0 0 14px;color:#111827;font-size:15px;line-height:1.6;">Hi ${escapeHtml(displayName)},</p>
    <p style="${P}">It's been a while since you used ConsentBit, and I wanted to check in.</p>
    <p style="${P}">I understand that priorities change, requirements evolve, and sometimes a tool just doesn't fit the moment.</p>
    <p style="${P}">But we'd love to know if there's anything we could have done better. Whether it was pricing, features, setup experience, or something else, your feedback genuinely matters to us.</p>
    <p style="${P}">And if you're considering coming back, we'd be happy to help you get started again.</p>
    <p style="margin:0 0 8px;color:#111827;font-size:15px;font-weight:600;">Here's what you can do:</p>
    <ul style="margin:0 0 22px;padding-left:20px;color:#6b7280;font-size:15px;line-height:1.8;">
      <li>Revisit ConsentBit and explore what's new.</li>
      <li>Find a plan that better fits your current needs.</li>
      <li>Get in touch with our team for help with your setup.</li>
    </ul>
    <p style="margin:0 0 24px;"><a href="${escapeHtml(comeBackUrl)}" style="${BTN}">Come Back to ConsentBit</a></p>
    <p style="${P}">Not ready to return? That's completely fine. Just hit reply and tell us what could have made your experience better.</p>
    <p style="${P}">We hope to see you again!</p>
    <p style="margin:18px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">Best Regards,<br/>Zita,<br/>Team ConsentBit</p>
    ${unsubscribeHtml}
    `
  );

  const text = `Hi ${displayName},

It's been a while since you used ConsentBit, and I wanted to check in.

I understand that priorities change, requirements evolve, and sometimes a tool just doesn't fit the moment.

But we'd love to know if there's anything we could have done better. Whether it was pricing, features, setup experience, or something else, your feedback genuinely matters to us.

And if you're considering coming back, we'd be happy to help you get started again.

Here's what you can do:
- Revisit ConsentBit and explore what's new.
- Find a plan that better fits your current needs.
- Get in touch with our team for help with your setup.

Come Back to ConsentBit: ${comeBackUrl}

Not ready to return? That's completely fine. Just hit reply and tell us what could have made your experience better.

We hope to see you again!

Best Regards,
Zita,
Team ConsentBit
${unsubscribeUrl ? `\nUnsubscribe: ${unsubscribeUrl}` : ''}`;

  const send = sendBrevoEmail(env, { replyTo: marketingReplyTo(env), from: marketingSender(env), to, name, subject, html, text }).catch((error) => {
    console.error('[Email] sendWinbackEmail failed:', error?.message);
    throw error;
  });
  if (ctx?.waitUntil) ctx.waitUntil(send);
  return send;
}

/**
 * Marketing sequence — Day 1 after signup.
 *
 * Only call this for users who have explicitly opted into marketing emails.
 *
 * @param {object} env
 * @param {ExecutionContext|null} ctx
 * @param {{ to: string, name?: string, unsubscribeUrl?: string }} opts
 */
export function sendMarketingDay1Email(
  env,
  ctx,
  { to, name, unsubscribeUrl }
) {
  const firstName = escapeHtml(name || 'there');
  const subject = 'Hello from ConsentBit!';

  const unsubscribeHtml = unsubscribeUrl
    ? `<p style="margin:20px 0 0;color:#9ca3af;font-size:12px;">
         <a href="${escapeHtml(unsubscribeUrl)}" style="color:#9ca3af;">Unsubscribe</a>
       </p>`
    : '';

  const html = layout(
    'A personal hello from Zita at ConsentBit.',
    `
      <p style="margin:0 0 14px;color:#111827;font-size:15px;">
        Hey ${firstName}!
      </p>

      <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
        I am Zita from team ConsentBit, extending support for your website banner.
      </p>

      <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
        Welcome to the ConsentBit community!
      </p>

      <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
        If you need any support, I am happy to help. Please respond to this
        email in case anything comes up!
      </p>

      <p style="margin:18px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">
        Best Regards,<br/>
        Zita,<br/>
        Team ConsentBit
      </p>
      ${unsubscribeHtml}
    `
  );

  const text = `Hey ${name || 'there'}!

I am Zita from team ConsentBit, extending support for your website banner.

Welcome to the ConsentBit community!

If you need any support, I am happy to help. Please respond to this email in case anything comes up!

Best Regards,
Zita,
Team ConsentBit
${unsubscribeUrl ? `\nUnsubscribe: ${unsubscribeUrl}` : ''}`;

  const send = sendBrevoEmail(env, { replyTo: marketingReplyTo(env), from: marketingSender(env),
    to,
    name,
    subject,
    html,
    text
  }).catch(error => {
    console.error('[Email] sendMarketingDay1Email failed:', error?.message);
    throw error;
  });

  if (ctx?.waitUntil) ctx.waitUntil(send);
  return send;
}


/**
 * Marketing sequence — Day 45 after signup.
 *
 * @param {object} env
 * @param {ExecutionContext|null} ctx
 * @param {{
 *   to: string,
 *   name?: string,
 *   companyName?: string,
 *   unsubscribeUrl?: string
 * }} opts
 */
export function sendMarketingDay45Email(
  env,
  ctx,
  { to, name, companyName, unsubscribeUrl }
) {
  const greetingName = escapeHtml(
    companyName || name || 'there'
  );

  const subject = 'Excited to see your trust in ConsentBit!';

  const unsubscribeHtml = unsubscribeUrl
    ? `<p style="margin:20px 0 0;color:#9ca3af;font-size:12px;">
         <a href="${escapeHtml(unsubscribeUrl)}" style="color:#9ca3af;">Unsubscribe</a>
       </p>`
    : '';

  const html = layout(
    'We would love to hear your feedback about ConsentBit.',
    `
      <p style="margin:0 0 14px;color:#111827;font-size:15px;">
        Hey ${greetingName}!
      </p>

      <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
        I am Zita from team ConsentBit, extending support for your website banner.
      </p>

      <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
        Is there anything you'd like us to do better? We would be happy to
        implement your suggestions.
      </p>

      <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
        On a side note: Do you manage multiple websites that might need
        ConsentBit? If yes, we have a Partner Program, and I'd be happy to
        introduce you to it.
      </p>

      <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.6;">
        If you need any support, I am happy to help. Please respond to this
        email in case anything comes up!
      </p>

      <p style="margin:18px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">
        Best Regards,<br/>
        Zita,<br/>
        Team ConsentBit
      </p>
      ${unsubscribeHtml}
    `
  );

  const text = `Hey ${companyName || name || 'there'}!

I am Zita from team ConsentBit, extending support for your website banner.

Is there anything you'd like us to do better? We would be happy to implement your suggestions.

On a side note: Do you manage multiple websites that might need ConsentBit? If yes, we have a Partner Program, and I'd be happy to introduce you to it.

If you need any support, I am happy to help. Please respond to this email in case anything comes up!

Best Regards,
Zita,
Team ConsentBit
${unsubscribeUrl ? `\nUnsubscribe: ${unsubscribeUrl}` : ''}`;

  const send = sendBrevoEmail(env, { replyTo: marketingReplyTo(env), from: marketingSender(env),
    to,
    name: companyName || name,
    subject,
    html,
    text
  }).catch(error => {
    console.error('[Email] sendMarketingDay45Email failed:', error?.message);
    throw error;
  });

  if (ctx?.waitUntil) ctx.waitUntil(send);
  return send;
}

/**
 * Marketing sequence — Day 13 of the free trial (the day before it ends).
 */
export function sendTrialEndingEmail(env, ctx, { to, name, planName, unsubscribeUrl }) {
  const subject = 'Your ConsentBit free trial ends tomorrow';
  const points = [
    'Effortless cookie consent management.',
    'Seamless website integration.',
    'Centralised control over your consent settings.',
    'Dedicated support whenever you need it.',
  ];
  const hello = `Hi ${name || 'there'},`;
  const before = [
    `Just a quick reminder! Your ConsentBit free trial for the ${planName} is ending tomorrow.`,
    "We hope you've enjoyed exploring a simpler, smarter way to manage website consent with ConsentBit.",
    "To continue enjoying uninterrupted access to your plan's features, now is the perfect time to upgrade and keep everything running smoothly.",
    `Why wait? Upgrade your ${planName} today and continue enjoying:`,
  ];
  const after = [
    'Your trial ends tomorrow, so make the most of your experience and secure your plan today!',
    "Need help choosing a plan or completing your upgrade? Just reply to this email — we're happy to help.",
    "Here's to better consent experiences!",
  ];
  const p = (t) => `<p style="margin:0 0 16px;color:#374151;font-size:15px;line-height:1.6;">${escapeHtml(t)}</p>`;

  const html = layout(
    subject,
    `
      ${[hello, ...before].map(p).join('')}
      <ul style="margin:0 0 16px;padding-left:20px;color:#374151;font-size:15px;line-height:1.8;">
        ${points.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}
      </ul>
      ${after.map(p).join('')}
      <p style="margin:22px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">
        Team ConsentBit<br/>
        Consent, Done Better.
      </p>
      ${unsubscribeUrl ? `<p style="margin:20px 0 0;font-size:12px;"><a href="${escapeHtml(unsubscribeUrl)}" style="color:#9ca3af;">Unsubscribe</a></p>` : ''}
    `
  );

  const text = [hello, ...before, points.map((t) => `- ${t}`).join('\n'), ...after, 'Team ConsentBit\nConsent, Done Better.']
    .concat(unsubscribeUrl ? [`Unsubscribe: ${unsubscribeUrl}`] : [])
    .join('\n\n');

  const send = sendBrevoEmail(env, { replyTo: marketingReplyTo(env), from: marketingSender(env),
    to,
    name,
    subject,
    html,
    text
  }).catch(error => {
    console.error('[Email] sendTrialEndingEmail failed:', error?.message);
    throw error;
  });

  if (ctx?.waitUntil) ctx.waitUntil(send);
  return send;
}

const CONSENTBIT_TRIAL_URL =
  'https://www.consentbit.com/?utm_source=newsletter&utm_medium=email&utm_campaign=newsletter&utm_content=post';

/**
 * Shared sender for Day 60 marketing emails.
 */
function sendDay60MarketingEmail(env, ctx, {
  to,
  name,
  companyName,
  subject,
  preheader,
  bodyHtml,
  bodyText,
  unsubscribeUrl
}) {
  const greetingName = escapeHtml(companyName || name || 'there');

  const unsubscribeHtml = unsubscribeUrl
    ? `<p style="margin:20px 0 0;color:#9ca3af;font-size:12px;">
         <a href="${escapeHtml(unsubscribeUrl)}" style="color:#9ca3af;">
           Unsubscribe
         </a>
       </p>`
    : '';

  const html = layout(
    preheader,
    `
      <p style="margin:0 0 18px;color:#111827;font-size:15px;">
        Hi ${greetingName},
      </p>

      ${bodyHtml}

      <p style="margin:22px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">
        Best Regards,<br/>
        Zita,<br/>
        Team ConsentBit
      </p>

      ${unsubscribeHtml}
    `
  );

  const text = `Hi ${companyName || name || 'there'},

${bodyText}

Best Regards,
Zita,
Team ConsentBit
${unsubscribeUrl ? `\nUnsubscribe: ${unsubscribeUrl}` : ''}`;

  const send = sendBrevoEmail(env, { replyTo: marketingReplyTo(env), from: marketingSender(env),
    to,
    name: companyName || name,
    subject,
    html,
    text
  }).catch(error => {
    console.error('[Email] Day 60 marketing email failed:', error?.message);
    throw error;
  });

  if (ctx?.waitUntil) ctx.waitUntil(send);
  return send;
}


/**
 * Sequence 2: Free Plan user — Day 60
 */
export function sendFreeUserDay60Email(env, ctx, {
  to,
  name,
  companyName,
  unsubscribeUrl
}) {
  const subject = 'Loving ConsentBit? Allow us to Do Better!';

  const bodyHtml = `
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      I am Zita from team ConsentBit, extending support for your website banner.
    </p>

    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      Have you been experiencing amazing traffic on your website?
    </p>

    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      If yes, our Basic Plan allows <strong>100,000 page views</strong>
      along with <strong>750 scans</strong>, at just <strong>$9 per month!</strong>
    </p>

    <p style="margin:24px 0;">
      <a href="${CONSENTBIT_TRIAL_URL}"
         style="${BTN}">
        Start your 14-day free trial today
      </a>
    </p>

    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      Want a special price? Reach out to us!
    </p>

    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      If you need any support, I am happy to help. Please respond to this
      email in case anything comes up!
    </p>
  `;

  const bodyText = `I am Zita from team ConsentBit, extending support for your website banner.

Have you been experiencing amazing traffic on your website?

If yes, our Basic Plan allows 100,000 page views along with 750 scans, at just $9 per month!

Start your 14-day free trial today:
${CONSENTBIT_TRIAL_URL}

Want a special price? Reach out to us!

If you need any support, I am happy to help. Please respond to this email in case anything comes up!`;

  return sendDay60MarketingEmail(env, ctx, {
    to,
    name,
    companyName,
    subject,
    preheader: 'Explore the ConsentBit Basic Plan as your website grows.',
    bodyHtml,
    bodyText,
    unsubscribeUrl
  });
}


/**
 * Sequence 3: Basic Plan user — Day 60
 */
export function sendBasicUserDay60Email(env, ctx, {
  to,
  name,
  companyName,
  unsubscribeUrl
}) {
  const subject = 'Ready for a little more with ConsentBit?';

  const bodyHtml = `
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      You've got the essentials of cookie consent covered with ConsentBit Basic.
      But as your website grows, your consent management needs can grow with it.
    </p>

    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      That's where <strong>ConsentBit Essential</strong> comes in.
    </p>

    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      With Essential, you can unlock more flexibility and capabilities to
      manage website consent, streamline your privacy setup, and stay better
      equipped as your website evolves.
    </p>

    <p style="margin:0 0 12px;color:#111827;font-size:15px;font-weight:600;">
      Why consider upgrading?
    </p>

    <ul style="margin:0 0 22px;padding-left:20px;color:#6b7280;font-size:15px;line-height:1.8;">
      <li>More room to grow with your website</li>
      <li>Access to additional consent management capabilities</li>
      <li>Greater flexibility as your requirements evolve</li>
      <li>Continued support from the ConsentBit team</li>
    </ul>

    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      Whether you're managing a growing website or simply looking for more
      control over your consent experience, Essential is a great next step.
    </p>

    <p style="margin:0 0 12px;color:#111827;font-size:15px;font-weight:600;">
      Ready to explore the upgrade?
    </p>

    <p style="margin:20px 0 24px;">
      <a href="${CONSENTBIT_TRIAL_URL}" style="${BTN}">
        Upgrade today
      </a>
    </p>

    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      Need help deciding? Just reply to this email. I'd be happy to help
      you find the right plan.
    </p>
  `;

  const bodyText = `You've got the essentials of cookie consent covered with ConsentBit Basic. But as your website grows, your consent management needs can grow with it.

That's where ConsentBit Essential comes in.

With Essential, you can unlock more flexibility and capabilities to manage website consent, streamline your privacy setup, and stay better equipped as your website evolves.

Why consider upgrading?
- More room to grow with your website
- Access to additional consent management capabilities
- Greater flexibility as your requirements evolve
- Continued support from the ConsentBit team

Whether you're managing a growing website or simply looking for more control over your consent experience, Essential is a great next step.

Ready to explore the upgrade?
${CONSENTBIT_TRIAL_URL}

Need help deciding? Just reply to this email. I'd be happy to help you find the right plan.`;

  return sendDay60MarketingEmail(env, ctx, {
    to,
    name,
    companyName,
    subject,
    preheader: 'Discover what ConsentBit Essential can offer your growing website.',
    bodyHtml,
    bodyText,
    unsubscribeUrl
  });
}


/**
 * Sequence 4: Essential Plan user — Day 60
 */
export function sendEssentialUserDay60Email(env, ctx, {
  to,
  name,
  companyName,
  unsubscribeUrl
}) {
  const subject = 'Outgrowing Essential? Meet Growth.';

  const bodyHtml = `
    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      You've already taken a smarter approach to website consent with
      ConsentBit Essential. Now, as your website and requirements evolve,
      it's time to unlock even more.
    </p>

    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      Introducing your next step: <strong>ConsentBit Growth.</strong>
    </p>

    <p style="margin:20px 0 24px;">
      <a href="${CONSENTBIT_TRIAL_URL}" style="${BTN}">
        Upgrade today
      </a>
    </p>

    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      Designed for growing businesses and websites that need more flexibility,
      scalability, and control over their consent management.
    </p>

    <p style="margin:0 0 12px;color:#111827;font-size:15px;font-weight:600;">
      Here's what makes Growth worth exploring:
    </p>

    <ul style="margin:0 0 22px;padding-left:20px;color:#6b7280;font-size:15px;line-height:1.8;">
      <li>More capacity to support your growing website needs</li>
      <li>Advanced consent management capabilities</li>
      <li>Greater flexibility as your digital presence expands</li>
      <li>A scalable solution that grows alongside your business</li>
    </ul>

    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      Why settle for managing today's requirements when you can be ready
      for tomorrow's growth?
    </p>

    <p style="margin:0 0 18px;color:#111827;font-size:15px;font-weight:600;">
      Ready to take the next step?
    </p>

    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      Have questions about whether Growth is right for you? Simply reply
      to this email. Our team would be happy to walk you through the possibilities.
    </p>

    <p style="margin:0 0 18px;color:#6b7280;font-size:15px;line-height:1.7;">
      Here's to growing smarter.
    </p>
  `;

  const bodyText = `You've already taken a smarter approach to website consent with ConsentBit Essential. Now, as your website and requirements evolve, it's time to unlock even more.

Introducing your next step: ConsentBit Growth.

Upgrade today:
${CONSENTBIT_TRIAL_URL}

Designed for growing businesses and websites that need more flexibility, scalability, and control over their consent management.

Here's what makes Growth worth exploring:
- More capacity to support your growing website needs
- Advanced consent management capabilities
- Greater flexibility as your digital presence expands
- A scalable solution that grows alongside your business

Why settle for managing today's requirements when you can be ready for tomorrow's growth?

Ready to take the next step?

Have questions about whether Growth is right for you? Simply reply to this email. Our team would be happy to walk you through the possibilities.

Here's to growing smarter.`;

  return sendDay60MarketingEmail(env, ctx, {
    to,
    name,
    companyName,
    subject,
    preheader: 'Discover the next step for your growing website with ConsentBit Growth.',
    bodyHtml,
    bodyText,
    unsubscribeUrl
  });
}
