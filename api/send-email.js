// api/send-email.js — Gmail OAuth sender (MNC-grade)
const { get, set } = require("./_redis");
const { pickSignature, resolveSignatureUser, placeSignature, signatureBlock, stripAttachmentIcon } = require("./_signature");
const { classifyGmailApiError, classifyGmailThrown } = require("./_sendErrors");
const { isOptedOut } = require("./_optout");
const { hasFailedBefore } = require("./_sendable");
const { holdOn } = require("./_suppression");
const sendcap = require("./_sendcap");

// ─── Token refresh with better error handling ────────────────────────────────────
async function getValidAccessToken(accountEmail = null) {
  // Support per-account keys for multi-Gmail setup
  const suffix = accountEmail ? `:${accountEmail.replace(/[^a-z0-9]/gi, '_')}` : '';
  const expiresAt = parseInt(await get(`gmail:expires_at${suffix}`) || "0");
  let accessToken = await get(`gmail:access_token${suffix}`);

  if (Date.now() > expiresAt - 60000) { // Refresh 1 minute before expiry
    const refreshToken = await get(`gmail:refresh_token${suffix}`);
    if (!refreshToken) {
      throw new Error("Gmail connection expired - please reconnect in Settings");
    }

    console.log(`🔄 [GMAIL TOKEN] Refreshing token for ${accountEmail || 'default account'}`);
    
    try {
      const res = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id:     process.env.GOOGLE_CLIENT_ID,
          client_secret: process.env.GOOGLE_CLIENT_SECRET,
          refresh_token: refreshToken,
          grant_type:    "refresh_token",
        }),
      });
      
      const data = await res.json();
      
      if (data.error) {
        console.error(`❌ [GMAIL TOKEN] Refresh failed: ${data.error_description}`);
        
        // If refresh token is invalid, clear all tokens to force re-auth
        if (data.error === 'invalid_grant') {
          await Promise.all([
            set(`gmail:access_token${suffix}`, ''),
            set(`gmail:refresh_token${suffix}`, ''),
            set(`gmail:expires_at${suffix}`, '0')
          ]);
          throw new Error("Gmail authorization expired - please reconnect in Settings");
        }
        
        throw new Error(`Token refresh failed: ${data.error_description}`);
      }
      
      accessToken = data.access_token;
      const newExpiresAt = Date.now() + (data.expires_in * 1000);
      
      await Promise.all([
        set(`gmail:access_token${suffix}`, accessToken),
        set(`gmail:expires_at${suffix}`, String(newExpiresAt))
      ]);
      
      console.log(`✅ [GMAIL TOKEN] Token refreshed successfully for ${accountEmail || 'default account'}`);
      
    } catch (fetchError) {
      console.error(`❌ [GMAIL TOKEN] Network error during refresh:`, fetchError.message);
      throw new Error("Failed to refresh Gmail token - check internet connection");
    }
  }
  
  return accessToken;
}

// ─── Fetch real file data from Postgres for MIME attachments ────────────────
async function fetchAttachmentData(attachments) {
  if (!attachments || !attachments.length) return [];
  try {
    const { getSql } = require("./_db");
    const sql = getSql();
    const ids = attachments.map(a => a.id);
    const rows = await sql`SELECT id, original_name, content_type, data FROM attachments WHERE id = ANY(${ids})`;
    return rows;
  } catch (e) {
    console.error("❌ [GMAIL] Failed to fetch attachment data:", e.message);
    return [];
  }
}

// ─── RFC 2822 builder with proper MIME multipart structure ─────────────────
function buildEmailRaw({ from, replyTo, to, subject, htmlBody, attachmentData = [] }) {
  const msgId = `<${Date.now()}.${Math.random().toString(36).slice(2)}@enginerds.in>`;

  // Extract plain text from HTML for text/plain version
  const plainText = htmlBody
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<(?:br|\/p|\/div|\/tr|\/h[1-6]|\/li)\s*\/?>/gi, '\n')   // keep line breaks (signature, paragraphs)
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n\s*\n\s*\n/g, '\n\n')
    .trim();

  // Wrap HTML at safe points (after >) to keep lines under 998 chars (RFC 5322)
  const htmlLines = [];
  let currentLine = '';
  for (let i = 0; i < htmlBody.length; i++) {
    currentLine += htmlBody[i];
    if (currentLine.length >= 900 && htmlBody[i] === '>') {
      htmlLines.push(currentLine);
      currentLine = '';
    }
  }
  if (currentLine) htmlLines.push(currentLine);
  const wrappedHtml = htmlLines.join('\r\n');

  const hasAttachments = attachmentData.length > 0;

  if (!hasAttachments) {
    // No attachments — original multipart/alternative structure
    const boundary = `----=_Part_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const lines = [
      `From: ${from}`, `Reply-To: ${replyTo}`, `To: ${to}`,
      `Subject: ${subject}`, `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${msgId}`, `MIME-Version: 1.0`,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      ``,
      `--${boundary}`,
      `Content-Type: text/plain; charset="UTF-8"`,
      `Content-Transfer-Encoding: 7bit`,
      ``, plainText, ``,
      `--${boundary}`,
      `Content-Type: text/html; charset="UTF-8"`,
      `Content-Transfer-Encoding: 8bit`,
      ``, wrappedHtml, ``,
      `--${boundary}--`,
    ].join('\r\n');
    return Buffer.from(lines, 'utf-8').toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // With attachments — multipart/mixed outer, multipart/alternative inner
  const mixedBoundary = `----=_Mixed_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const altBoundary   = `----=_Alt_${Date.now() + 1}_${Math.random().toString(36).slice(2)}`;

  const lines = [
    `From: ${from}`, `Reply-To: ${replyTo}`, `To: ${to}`,
    `Subject: ${subject}`, `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${msgId}`, `MIME-Version: 1.0`,
    `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
    ``,
    `--${mixedBoundary}`,
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
    ``,
    `--${altBoundary}`,
    `Content-Type: text/plain; charset="UTF-8"`,
    `Content-Transfer-Encoding: 7bit`,
    ``, plainText, ``,
    `--${altBoundary}`,
    `Content-Type: text/html; charset="UTF-8"`,
    `Content-Transfer-Encoding: 8bit`,
    ``, wrappedHtml, ``,
    `--${altBoundary}--`,
  ];

  // Append each file as a real MIME attachment part (base64, 76-char lines per RFC 2045)
  for (const att of attachmentData) {
    const b64 = att.data.replace(/\s/g, '');
    const chunks = b64.match(/.{1,76}/g) || [b64];
    lines.push('');
    lines.push(`--${mixedBoundary}`);
    lines.push(`Content-Type: ${att.content_type}; name="${att.original_name}"`);
    lines.push(`Content-Disposition: attachment; filename="${att.original_name}"`);
    lines.push(`Content-Transfer-Encoding: base64`);
    lines.push('');
    lines.push(...chunks);
  }

  lines.push('', `--${mixedBoundary}--`);

  return Buffer.from(lines.join('\r\n'), 'utf-8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ─── HTML body builder (improved deliverability) ─────────────────────────────────
// Files are now sent as real MIME attachments — no link section in the body.
// signatureHtml = the uploaded / Gmail signature (optional, see _signature.js). When
// present it replaces the name/company lines after the closing word ("Best,\nName\n
// Company" → "Best," + signature); with no sign-off it goes after the last paragraph.
function buildHtmlBody(plainText, leadId, email, appUrl, campaignId = null, interestHtml = '', signatureHtml = '') {
  // Query-param tracking URLs — reliable across all Vercel rewrite configs.
  // Path-based URLs (/api/track/open/id/cid) lost the path after Vercel rewrite;
  // query params are passed through intact.
  const pixelParams = campaignId
    ? `id=${leadId}&cid=${campaignId}`
    : `id=${leadId}`;
  const trackingPixelUrl = `${appUrl}/api/track-open?${pixelParams}`;

  const sigBlock = signatureBlock(signatureHtml);
  const { paras: rawParas, sigAfter, closerIdx } = placeSignature(stripAttachmentIcon(plainText).split(/\n{2,}/), signatureHtml);
  // Quick Response buttons sit ABOVE the signature (above "Best," when the body has a sign-off).
  // With no signature they stay at the very end, as before.
  const buttonsAbove = !!(signatureHtml && interestHtml);

  const paragraphs = rawParas
    .map(p => p.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"))
    .map((para, idx) => {
      // Wrap links through /api/track-click. Matches full http(s) URLs AND bare
      // "www.example.com" domains — Gmail auto-links those, so an unwrapped one
      // sends the click straight to the destination and we never see it.
      // Text is already HTML-escaped here ('&' is '&amp;'): recover the real URL
      // for the redirect target, and keep trailing punctuation out of the link.
      const tracked = para.replace(/\n/g, "<br>").replace(
        /(https?:\/\/[^\s<"]+|(?<![\w@.\/-])www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<"]*)?)/gi,
        (m) => {
          const trail = (m.match(/[.,;:!?)\]]+$/) || [''])[0];
          const shown = trail ? m.slice(0, -trail.length) : m;
          const real  = shown.replace(/&amp;/g, '&');
          const dest  = /^https?:\/\//i.test(real) ? real : `https://${real}`;
          const clickParams = campaignId
            ? `id=${leadId}&cid=${campaignId}&url=${encodeURIComponent(dest)}`
            : `id=${leadId}&url=${encodeURIComponent(dest)}`;
          return `<a href="${appUrl}/api/track-click?${clickParams}" style="color:#1a73e8;text-decoration:none;">${shown}</a>${trail}`;
        }
      )
      // Closing line sits tight against the signature (like a normal Gmail compose)
      const gap = idx === sigAfter && sigBlock ? '0 0 2px 0' : '0 0 14px 0';
      let html = '';
      if (buttonsAbove && closerIdx >= 0 && idx === closerIdx) html += interestHtml;       // above "Best,"
      html += `<p style="margin:${gap};">${tracked}</p>`;
      if (idx === sigAfter) {
        if (buttonsAbove && closerIdx < 0) html += interestHtml;                           // no sign-off: right above the signature
        html += sigBlock;
      }
      return html;
    })
    .join('')

  const trackingPixel = `<img src="${trackingPixelUrl}" width="1" height="1" alt="" style="display:none;border:0;">`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
</head>
<body style="margin:0;padding:0;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#000000;background:#ffffff;">
  <div style="padding:12px 16px;">
    ${paragraphs}
    ${buttonsAbove ? '' : interestHtml}
  </div>
  ${trackingPixel}
</body>
</html>`
}

// ─── Handler ──────────────────────────────────────────────────────────────────
module.exports = async (req, res) => {
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  const { leadId, to, subject, body, senderName, replyTo, gmailUser, fromEmail, campaignId, attachments, interestHtml } = req.body;
  const appUrl = process.env.APP_URL || "https://enginerdsmail.vercel.app";

  if (!leadId || !to || !subject || !body)
    return res.status(400).json({ error: "Missing required fields: leadId, to, subject, body" });

  let slotId = null;   // daily-cap slot taken for this send (see _sendcap.js)
  try {
    // Opt-out check (case-insensitive, one shared table — see _optout.js). If the check itself
    // can't be made we do NOT send: better a delayed email than one to someone who opted out.
    let optedOut;
    try { optedOut = await isOptedOut(to); }
    catch (e) {
      console.error("send-email: opt-out check failed — not sending:", e.message);
      return res.status(503).json({ success: false, error: "Could not verify the opt-out list — email not sent", reason: "Opt-out check unavailable", kind: "transient" });
    }
    if (optedOut) return res.status(200).json({ success: false, skipped: true, reason: "UNSUBSCRIBED" });
    // Never again to an address whose e-mail once FAILED or BOUNCED (owner's rule — see _sendable.js).
    const failedBefore = await hasFailedBefore(to).catch(e => { console.warn("send-email: failed-history check skipped:", e.message); return false; });
    if (failedBefore) return res.status(200).json({ success: false, skipped: true, reason: "FAILED_BEFORE", detail: `An earlier email to this address ${failedBefore === "BOUNCED" ? "bounced" : "failed"} — not sent again` });

    // Closure / active-conversation hold (see _suppression.js) — a held address is never mailed.
    const hold = await holdOn(to).catch(e => { console.warn("send-email: hold check skipped:", e.message); return null; });
    if (hold) return res.status(200).json({ success: false, skipped: true, reason: hold.type === "closure" ? "HOLD_CLOSURE" : "HOLD_CONVERSATION", detail: `${hold.type === "closure" ? "Closure hold" : "Active-conversation hold"}${hold.reason ? " — " + hold.reason : ""}` });

    // Use per-account token if gmailUser specified (multi-Gmail round-robin)
    const accessToken  = await getValidAccessToken(gmailUser || null);
    const gmailAccount = gmailUser || await get("gmail:email");
    if (!gmailAccount) throw new Error("Gmail not connected — please reconnect in Settings");
    // fromEmail = "Send mail as" alias (e.g. admin@enginerds.in)
    // Falls back to the OAuth Gmail address if no alias is set
    const effectiveFrom = fromEmail || gmailAccount;
    const from          = `${senderName || "Enginerds Tech"} <${effectiveFrom}>`;
    // Signature: the one uploaded in Settings by whoever owns this send, else the
    // Gmail "Send mail as" signature (alias first, then the account itself).
    // Never blocks a send — returns '' on any problem.
    const sigUserId     = await resolveSignatureUser({ campaignId, authorization: req.headers.authorization, userId: req.body.userId });
    const signatureHtml = await pickSignature({ userId: sigUserId, gmail: { accessToken, addresses: [effectiveFrom, gmailAccount] } });
    const htmlBody      = buildHtmlBody(body, leadId, to, appUrl, campaignId, interestHtml || '', signatureHtml);
    const attachmentData = await fetchAttachmentData(attachments || []);
    const raw           = buildEmailRaw({ from, replyTo: replyTo || gmailAccount, to, subject, htmlBody, attachmentData });

    // 10-second guard: store send timestamp before handing off to Gmail API.
    // trackOpen() in _redis.js rejects any pixel hit within 10s of this value.
    // TTL = 7 days — covers any delayed delivery; expires safely on its own.
    // DAILY CAP — enforced here, on the server, for every caller (see _sendcap.js). The slot is
    // taken BEFORE the message is handed to Gmail, so parallel requests cannot overshoot.
    let slot;
    try { slot = await sendcap.reserve({ sender: gmailAccount, type: "gmail", leadId, campaignId }); }
    catch (e) {
      console.error("send-email: daily-cap check failed — not sending:", e.message);
      return res.status(503).json({ success: false, error: "Could not check the daily sending cap — email not sent", reason: "Daily-cap check unavailable", kind: "transient" });
    }
    if (!slot.ok) {
      console.warn(`send-email: daily cap reached for ${gmailAccount} (${slot.used}/${slot.cap}) — not sent`);
      return res.json({ success: false, rateLimited: true, capReached: true, used: slot.used, cap: slot.cap, resetAt: slot.resetAt, reason: `Daily cap reached for ${gmailAccount}: ${slot.used} of ${slot.cap} sent in the last 24 hours` });
    }
    slotId = slot.id;

    const fhKey = `email:first-hit:${leadId}:${campaignId || 'direct'}`;
    await set(fhKey, String(Date.now()), 7 * 24 * 3600).catch(() => {});

    const sendRes = await fetch((process.env.GMAIL_API_BASE || "https://gmail.googleapis.com") + "/gmail/v1/users/me/messages/send", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ raw }),
    });

    // Catch rate-limiting BEFORE parsing as a generic error
    if (sendRes.status === 429) {
      await sendcap.release(slotId); slotId = null;   // Gmail refused it → the slot was not used
      const rl = await sendRes.json().catch(() => ({}))
      const reason = rl.error?.message || 'Gmail daily sending quota exceeded'
      console.warn("send-email: Gmail rate limited —", reason)
      return res.json({ success: false, rateLimited: true, reason })
    }

    const result = await sendRes.json();
    if (result.error) {
      await sendcap.release(slotId); slotId = null;   // Gmail answered with an error → nothing was sent
      const gmailMsg  = result.error.message || 'Gmail send failed'
      const gmailCode = result.error.code || 0
      // Quota / rate-limit errors from the Gmail API
      const isRateLimit =
        gmailCode === 429 ||
        /rateLimitExceeded|userRateLimitExceeded|User-rate-limit|quota.*exceeded|daily.*limit|too many/i.test(gmailMsg)
      if (isRateLimit) {
        console.warn("send-email: Gmail quota —", gmailMsg)
        return res.json({ success: false, rateLimited: true, reason: gmailMsg })
      }
      // Tell the caller WHY it failed (see _sendErrors.js): a bad address is permanent (bounce),
      // an account problem is skipped, a Gmail 5xx is safe to retry tomorrow.
      const kind = classifyGmailApiError(gmailCode, gmailMsg)
      if (kind === 'permanent') return res.json({ success: false, bounced: true, reason: gmailMsg, kind })
      console.error(`send-email: Gmail API ${gmailCode} (${kind}) — ${gmailMsg}`)
      return res.status(500).json({ error: gmailMsg, reason: gmailMsg, kind })
    }

    await sendcap.confirm(slotId);
    // Remember the Gmail thread: a later message in it that is not ours is a reply to THIS send (see _replies.js).
    await require("./_replies").recordSent({ mailbox: gmailAccount, threadId: result.threadId, msgId: result.id, leadId, email: to, campaignId });
    res.json({ success: true, messageId: result.id, threadId: result.threadId || null });
  } catch (err) {
    console.error("send-email error:", err.message);
    // Give the slot back only when nothing can have been sent; an unknown outcome keeps it used.
    if (slotId) { if (classifyGmailThrown(err.message) === "unknown") await sendcap.confirm(slotId, "unknown"); else await sendcap.release(slotId); }
    res.status(500).json({ error: err.message, reason: err.message, kind: classifyGmailThrown(err.message) });
  }
};

// Exposed for tests / diagnostics (the default export stays the request handler).
module.exports.buildHtmlBody = buildHtmlBody;
module.exports.getValidAccessToken = getValidAccessToken;
