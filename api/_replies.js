// api/_replies.js — reply tracking.
//
// What it does
//   · Every e-mail sent through Gmail records its Gmail thread (table sent_threads). A later message in
//     that thread which is not ours is a reply to exactly that send — the campaign is known for sure.
//   · scanAll() reads EVERY connected Gmail mailbox (not just a "default" one), looks only at messages
//     it has not seen before, and matches each one to a lead:
//         1. thread   – same Gmail thread as something we sent
//         2. email    – the From address is one we mailed
//         3. domain   – same company domain as a lead we mailed (never gmail.com-style shared domains,
//                       and only when the message really is a reply)
//   · Each matched message is classified:
//         reply        a person answered                → campaign row REPLIED, lead stage REPLIED,
//                                                         active-conversation hold, follow-up task
//         unsubscribe  a person answered "remove me" / "no thanks" → opt-out
//         auto         out-of-office / automatic reply  → recorded only, the lead stays mailable
//         bounce       mailer-daemon said undeliverable → campaign row + lead BOUNCED (never mailed again)
//   · Everything found is kept in table `replies` (the Replies page reads it).
//
// Only mail that arrives in a connected Gmail mailbox can be seen. SMTP-only senders have no inbox here.

const { getSql } = require("./_db");
const { get, set, ensureTable } = require("./_redis");
const leadstore = require("./_leadstore");
const supp = require("./_suppression");

const GMAIL = () => (process.env.GMAIL_API_BASE || "https://gmail.googleapis.com") + "/gmail/v1/users/me";
const norm = s => String(s == null ? "" : s).trim().toLowerCase();
const domainOf = e => norm(e).split("@")[1] || "";
const KINDS = ["reply", "auto", "bounce", "unsubscribe"];
const FIRST_SCAN_DAYS = 30;       // how far back the very first scan of a mailbox looks
const OVERLAP_MS = 6 * 3600e3;    // every scan re-lists the last 6 h (already-seen messages are skipped)
const MAX_PAGES = 15;             // × 100 messages per scan per mailbox
// A reply never downgrades a closed / decided stage.
const KEEP_STAGE = new Set(["WON", "LOST", "UNSUBSCRIBED", "NOT-INTERESTED", "DEMO", "QUOTED"]);

let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    await ensureTable();
    const sql = getSql();
    await sql`CREATE TABLE IF NOT EXISTS sent_threads (
      id SERIAL PRIMARY KEY, mailbox TEXT, thread_id TEXT, gmail_msg_id TEXT, lead_id TEXT, lead_email_lc TEXT, campaign_id TEXT, at BIGINT)`;
    await sql`CREATE INDEX IF NOT EXISTS sent_threads_thread ON sent_threads (thread_id)`;
    await sql`CREATE TABLE IF NOT EXISTS replies (
      id SERIAL PRIMARY KEY, mailbox TEXT NOT NULL, gmail_msg_id TEXT NOT NULL, thread_id TEXT,
      lead_id TEXT, user_id TEXT, lead_email TEXT, lead_name TEXT, lead_company TEXT,
      from_email TEXT, from_name TEXT, campaign_id TEXT, kind TEXT NOT NULL, matched_by TEXT,
      subject TEXT, snippet TEXT, received_at BIGINT, created_at BIGINT,
      handled BOOLEAN DEFAULT false, handled_by TEXT, handled_at BIGINT, outcome TEXT,
      UNIQUE (mailbox, gmail_msg_id))`;
    await sql`CREATE INDEX IF NOT EXISTS replies_user ON replies (user_id, received_at DESC)`;
    await sql`CREATE INDEX IF NOT EXISTS replies_lead ON replies (lead_id)`;
    await sql`CREATE TABLE IF NOT EXISTS reply_scanned (mailbox TEXT NOT NULL, gmail_msg_id TEXT NOT NULL, at BIGINT, PRIMARY KEY (mailbox, gmail_msg_id))`;
    await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS replied_at BIGINT`.catch(() => {});
    await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS failure_reason TEXT`.catch(() => {});
  })().catch(e => { ready = null; throw e; });
  return ready;
}

// Called by send-email.js after Gmail accepted a message. Never throws.
async function recordSent({ mailbox, threadId, msgId, leadId, email, campaignId }) {
  try {
    if (!threadId) return;
    await ensure();
    await getSql()`INSERT INTO sent_threads (mailbox, thread_id, gmail_msg_id, lead_id, lead_email_lc, campaign_id, at)
      VALUES (${norm(mailbox)}, ${String(threadId)}, ${msgId || null}, ${leadId || null}, ${norm(email)}, ${campaignId || null}, ${Date.now()})`;
  } catch (e) { console.warn("[REPLIES] could not record the sent thread:", e.message); }
}

// ── Classification ─────────────────────────────────────────────────────────────────────────────
const RE_BOUNCE_FROM = /mailer-daemon|postmaster@|mail delivery (sub)?system|microsoftexchange[0-9a-f]*@/i;
const RE_BOUNCE_SUBJ = /^\s*(undeliverable|undelivered mail|delivery status notification|mail delivery (failed|failure)|delivery (failure|has failed)|returned mail|failure notice|message not delivered|non[- ]?delivery|address not found|couldn.t be delivered)/i;
const RE_SOFT        = /\(delay\)|delayed|delay notification|will be retried|still trying|temporar/i;
const RE_AUTO_SUBJ   = /^\s*(automatic reply|auto[- ]?reply|autoreply|auto[- ]?response|auto:|out of (the )?office|ooo\b|away from (the )?office|on (annual |sick |maternity )?leave|abwesen|absence|thank you for (your )?(e-?mail|message|contacting|getting in touch)|we have received your (e-?mail|message|enquiry|inquiry))/i;
const RE_REPLY_SUBJ  = /^\s*(re|aw|sv|antw|ré|rv|res)\s*(\[\d+\])?\s*:/i;
// What a person writes when they want out. Tested only against THEIR words (quoted text is cut first).
const RE_UNSUB       = /\b(unsubscribe|un-subscribe|remove (me|us|my (e-?mail|address|name)|this (e-?mail|address))|take (me|us) off|opt(ing)? ?out|stop (e-?mailing|mailing|sending|contacting|messaging)|do ?n[o']t (contact|e-?mail|mail|message) (me|us)|no (more|further) (e-?mails?|contact|messages)|not interested|no,? thank(s| ?you))\b/i;
const RE_QUOTE       = /(\bOn\s.{4,90}?\swrote:|-{2,}\s*Original Message\s*-{2,}|\bFrom:\s.{1,120}?\bSent:|_{10,}|\bSent from my )/i;

// Gmail snippets arrive HTML-escaped, sometimes with invisible characters.
const decode = v => String(v || "").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
  .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, "").replace(/\s+/g, " ").trim();

function ownWords(snippet) {
  const s = decode(snippet);
  const m = s.match(RE_QUOTE);
  return (m ? s.slice(0, m.index) : s).trim();
}

function parseFrom(v) {
  const s = String(v || "");
  const m = s.match(/<([^>]+)>/);
  const email = norm(m ? m[1] : s.replace(/^.*\s/, ""));
  const name = (m ? s.slice(0, m.index) : "").replace(/^["'\s]+|["'\s]+$/g, "");
  return { email, name };
}

// headers: lower-cased name → value
function classify({ headers, from, subject, snippet }) {
  const auto = norm(headers["auto-submitted"]);
  const prec = norm(headers["precedence"]);
  const ctype = norm(headers["content-type"]);
  const bounce = RE_BOUNCE_FROM.test(from) || RE_BOUNCE_SUBJ.test(subject) || /report-type="?delivery-status/.test(ctype);
  if (bounce) return { kind: RE_SOFT.test(subject) ? "soft-bounce" : "bounce" };
  const isAuto = (auto && auto !== "no") || !!headers["x-autoreply"] || !!headers["x-autorespond"] || /auto[_-]?reply/.test(prec) || RE_AUTO_SUBJ.test(subject);
  const isList = !!headers["list-id"] || !!headers["list-unsubscribe"] || /bulk|list|junk/.test(prec);
  const replyLike = !!headers["in-reply-to"] || RE_REPLY_SUBJ.test(subject);
  if (isAuto) return { kind: "auto", isList, replyLike };
  return { kind: RE_UNSUB.test(ownWords(snippet)) ? "unsubscribe" : "reply", isList, replyLike };
}

// ── Gmail helpers ──────────────────────────────────────────────────────────────────────────────
async function gmail(token, path) {
  const r = await fetch(GMAIL() + path, { headers: { Authorization: `Bearer ${token}` } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) { const e = new Error((d.error && d.error.message) || `Gmail answered ${r.status}`); e.status = r.status; throw e; }
  return d;
}

// Accounts that have a stored Gmail refresh token: [null (legacy default key) | "hello_enginerds_in", …]
async function connectedAccounts() {
  await ensureTable();
  const rows = await getSql()`SELECT key FROM kv_store WHERE key LIKE 'gmail:refresh_token%' AND length(value) > 5`;
  const out = [];
  for (const r of rows) {
    const rest = r.key.slice("gmail:refresh_token".length);
    if (rest === "") out.push(null); else if (rest[0] === ":") out.push(rest.slice(1));
  }
  return out;
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const it = items[i++]; await fn(it); } }));
}

// ── What we have sent (for matching) ───────────────────────────────────────────────────────────
async function buildContext() {
  const sql = getSql();
  const SHARED = require("./data").SHARED_DOMAINS || new Set();
  const since = Date.now() - 180 * 86400e3;
  const rows = await sql`
    SELECT DISTINCT ON (lower(trim(lead_email))) lower(trim(lead_email)) AS lc, lead_id, user_id, campaign_id, lead_name, lead_company, lead_email, sent_at
    FROM campaign_leads
    WHERE status IN ('SENT', 'REPLIED', 'BOUNCED') AND coalesce(trim(lead_email), '') <> '' AND coalesce(sent_at, 0) > ${since}
    ORDER BY lower(trim(lead_email)), sent_at DESC NULLS LAST`.catch(() => []);
  const byEmail = new Map(), byDomain = new Map();
  for (const r of rows) {
    byEmail.set(r.lc, r);
    const d = domainOf(r.lc);
    if (d && !SHARED.has(d)) { const cur = byDomain.get(d); if (!cur || Number(r.sent_at) > Number(cur.sent_at)) byDomain.set(d, r); }
  }
  // where each lead lives (which user's list) + its current name/company
  const leadById = new Map();
  for (const store of await leadstore.readAll())
    for (const l of store.leads) if (l && l.id && !leadById.has(l.id)) leadById.set(l.id, { key: store.key, userId: store.userId, lead: l });
  return { byEmail, byDomain, leadById, SHARED };
}

// ── Effects of one newly found message ─────────────────────────────────────────────────────────
async function addFollowUpTask(userId, rec) {
  const sql = getSql();
  const tKey = !userId || userId === "admin" ? "crm:activity" : `crm:activity:${userId}`;
  const raw = await sql`SELECT value FROM kv_store WHERE key = ${tKey} LIMIT 1`;
  let activity = []; try { activity = raw.length ? JSON.parse(raw[0].value) : []; } catch {}
  if (!Array.isArray(activity)) activity = [];
  if (activity.some(a => a && a.type === "reply-followup" && a.leadId === rec.lead_id && !a.done)) return;
  activity.unshift({
    id: `task_reply_${Date.now()}_${String(rec.lead_id).slice(-4)}`, type: "reply-followup", leadId: rec.lead_id,
    title: `🚨 ${rec.lead_name || rec.lead_email} replied to your email!`, detail: "They replied — this is a hot lead. Follow up NOW.",
    priority: "HIGH", dueDate: new Date().toISOString().split("T")[0], done: false, createdAt: Date.now(), autoCreated: true,
  });
  await sql`INSERT INTO kv_store (key, value, expires_at) VALUES (${tKey}, ${JSON.stringify(activity)}, NULL) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
}

async function applyEffects(rec, ctx) {
  const sql = getSql();
  const where = ctx.leadById.get(rec.lead_id);
  const key = where ? where.key : leadstore.keyFor(rec.user_id);
  const owner = where ? where.userId : rec.user_id;
  const at = Number(rec.received_at) || Date.now();
  const day = new Date(at).toISOString().slice(0, 10);
  const warn = what => e => console.warn(`[REPLIES] ${what} failed for ${rec.lead_email}:`, e.message);

  if (rec.kind === "auto") {
    if (rec.lead_id) await leadstore.patchLeadById(key, rec.lead_id, l => Number(l.autoReplyAt) >= at ? l : { ...l, autoReplyAt: at }).catch(warn("auto-reply stamp"));
    return;
  }

  if (rec.kind === "bounce") {
    const reason = ("Bounced: " + (rec.subject || "delivery failed")).slice(0, 300);
    if (rec.campaign_id && rec.lead_id) await sql`UPDATE campaign_leads SET status = 'BOUNCED', failure_reason = ${reason} WHERE campaign_id = ${rec.campaign_id} AND lead_id = ${rec.lead_id} AND status = 'SENT'`.catch(warn("bounce row"));
    else await sql`UPDATE campaign_leads SET status = 'BOUNCED', failure_reason = ${reason} WHERE id = (SELECT id FROM campaign_leads WHERE lower(trim(lead_email)) = ${norm(rec.lead_email)} AND status = 'SENT' ORDER BY sent_at DESC NULLS LAST LIMIT 1)`.catch(warn("bounce row"));
    if (rec.lead_id) await leadstore.patchLeadById(key, rec.lead_id, l => (l.status === "UNSUBSCRIBED" || l.status === "BOUNCED") ? l
      : { ...l, status: "BOUNCED", notes: (l.notes || "") + `\n[${new Date().toISOString()}] Email bounced (found in the mailbox). Not sent again.` }).catch(warn("bounce lead"));
    return;
  }

  // reply / unsubscribe — a person wrote back
  if (rec.campaign_id && rec.lead_id)
    await sql`UPDATE campaign_leads SET status = 'REPLIED', replied_at = ${at} WHERE campaign_id = ${rec.campaign_id} AND lead_id = ${rec.lead_id} AND status = 'SENT'`.catch(warn("campaign row"));
  if (rec.lead_id) await leadstore.patchLeadById(key, rec.lead_id, l => ({
    ...l,
    repliedAt: Math.max(Number(l.repliedAt) || 0, at),
    replyCount: (Number(l.replyCount) || 0) + 1,
    pipelineStage: KEEP_STAGE.has(l.pipelineStage) ? l.pipelineStage : "REPLIED",
  })).catch(warn("lead update"));

  if (rec.kind === "unsubscribe") {
    await require("./_optout").optOut({ email: rec.lead_email, leadId: rec.lead_id, campaignId: rec.campaign_id, userId: owner, name: rec.lead_name, company: rec.lead_company, source: "reply-unsubscribe" }).catch(warn("opt-out"));
    return;
  }
  // They answered: a person should now talk to them → active-conversation hold (released on Interests → On hold).
  await supp.addHold({ email: rec.lead_email, type: "conversation", reason: "Reply received " + day, leadId: rec.lead_id, userId: owner, name: rec.lead_name, company: rec.lead_company, by: "reply-detected" }).catch(warn("hold"));
  if (rec.lead_id) await addFollowUpTask(owner, rec).catch(warn("follow-up task"));
  try { require("./sse").emit("reply_event", { leadId: rec.lead_id, leadName: rec.lead_name, email: rec.from_email, ts: Date.now() }); } catch {}
}

// ── Scan one mailbox ───────────────────────────────────────────────────────────────────────────
async function scanMailbox(account, ctx) {
  const sql = getSql();
  const token = await require("./send-email").getValidAccessToken(account);
  if (!token) throw new Error("Gmail is not connected");
  const mailbox = norm((await gmail(token, "/profile")).emailAddress) || norm(account);
  const lastKey = `replies:last_scan:${mailbox}`;
  const last = Number(await get(lastKey)) || 0;
  const startedAt = Date.now();
  const since = last ? last - OVERLAP_MS : startedAt - FIRST_SCAN_DAYS * 86400e3;
  const q = `-in:sent -in:draft -in:chats -in:trash -from:me after:${Math.floor(since / 1000)}`;

  // 1) list
  const listed = [];
  let pageToken = "", truncated = false;
  for (let p = 0; p < MAX_PAGES; p++) {
    const d = await gmail(token, `/messages?maxResults=100&includeSpamTrash=true&q=${encodeURIComponent(q)}${pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : ""}`);
    for (const m of d.messages || []) listed.push(m);
    pageToken = d.nextPageToken || "";
    if (!pageToken) break;
    if (p === MAX_PAGES - 1) truncated = true;
  }
  // 2) drop the ones already looked at
  const ids = listed.map(m => m.id);
  const seen = new Set(ids.length ? (await sql`SELECT gmail_msg_id FROM reply_scanned WHERE mailbox = ${mailbox} AND gmail_msg_id = ANY(${ids})`).map(r => r.gmail_msg_id) : []);
  const fresh = listed.filter(m => !seen.has(m.id));
  // 3) threads of our own sends
  const threadIds = [...new Set(fresh.map(m => m.threadId).filter(Boolean))];
  const threads = new Map();
  if (threadIds.length) for (const r of await sql`SELECT thread_id, lead_id, lead_email_lc, campaign_id, at FROM sent_threads WHERE thread_id = ANY(${threadIds}) ORDER BY at ASC`) threads.set(r.thread_id, r);

  const found = [], byKind = {};
  let failed = 0;
  const HEAD = ["From", "Subject", "Auto-Submitted", "X-Autoreply", "X-Autorespond", "Precedence", "X-Failed-Recipients", "In-Reply-To", "List-Id", "List-Unsubscribe", "Content-Type"].map(h => "&metadataHeaders=" + h).join("");

  await pool(fresh, 5, async m => {
    try {
      const d = await gmail(token, `/messages/${m.id}?format=metadata${HEAD}`);
      const headers = {};
      for (const h of (d.payload && d.payload.headers) || []) headers[String(h.name).toLowerCase()] = h.value;
      const { email: fromEmail, name: fromName } = parseFrom(headers["from"]);
      const subject = String(headers["subject"] || "").slice(0, 300);
      const snippet = decode(d.snippet);
      const receivedAt = Number(d.internalDate) || Date.now();
      const done = () => sql`INSERT INTO reply_scanned (mailbox, gmail_msg_id, at) VALUES (${mailbox}, ${m.id}, ${Date.now()}) ON CONFLICT DO NOTHING`;
      if ((d.labelIds || []).includes("SENT") || !fromEmail || fromEmail === mailbox) return done();

      const c = classify({ headers, from: headers["from"] || "", subject, snippet });
      if (c.kind === "soft-bounce") return done();
      const th = threads.get(d.threadId || m.threadId);
      let target = null, matchedBy = null;

      if (c.kind === "bounce") {
        const failedTo = norm(String(headers["x-failed-recipients"] || "").split(",")[0]);
        const inText = (snippet.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || []).map(norm).find(e => ctx.byEmail.has(e));
        if (th) { target = { lead_id: th.lead_id, lead_email: th.lead_email_lc, campaign_id: th.campaign_id }; matchedBy = "thread"; }
        else if (failedTo && ctx.byEmail.has(failedTo)) { target = ctx.byEmail.get(failedTo); matchedBy = "email"; }
        else if (inText) { target = ctx.byEmail.get(inText); matchedBy = "email"; }
      } else {
        if (th) { target = { lead_id: th.lead_id, lead_email: th.lead_email_lc, campaign_id: th.campaign_id }; matchedBy = "thread"; }
        else if (ctx.byEmail.has(fromEmail)) {
          if (c.isList && !c.replyLike) return done();          // a newsletter from an address we mailed is not a reply
          target = ctx.byEmail.get(fromEmail); matchedBy = "email";
        } else if (c.replyLike && !c.isList && ctx.byDomain.has(domainOf(fromEmail))) { target = ctx.byDomain.get(domainOf(fromEmail)); matchedBy = "domain"; }
      }
      if (!target) return done();

      // fill in who that is
      const sentRow = ctx.byEmail.get(norm(target.lead_email)) || {};
      const where = ctx.leadById.get(target.lead_id);
      const rec = {
        mailbox, gmail_msg_id: m.id, thread_id: d.threadId || m.threadId || null,
        lead_id: target.lead_id || sentRow.lead_id || null,
        user_id: (where && where.userId) || target.user_id || sentRow.user_id || null,
        lead_email: (where && where.lead.email) || target.lead_email || sentRow.lead_email || "",
        lead_name: (where && where.lead.name) || target.lead_name || sentRow.lead_name || "",
        lead_company: (where && where.lead.company) || target.lead_company || sentRow.lead_company || "",
        from_email: fromEmail, from_name: fromName.slice(0, 200),
        campaign_id: target.campaign_id || sentRow.campaign_id || null,
        kind: c.kind, matched_by: matchedBy, subject, snippet: snippet.slice(0, 500), received_at: receivedAt,
      };
      const ins = await sql`
        INSERT INTO replies (mailbox, gmail_msg_id, thread_id, lead_id, user_id, lead_email, lead_name, lead_company, from_email, from_name, campaign_id, kind, matched_by, subject, snippet, received_at, created_at)
        VALUES (${rec.mailbox}, ${rec.gmail_msg_id}, ${rec.thread_id}, ${rec.lead_id}, ${rec.user_id}, ${rec.lead_email}, ${rec.lead_name}, ${rec.lead_company}, ${rec.from_email}, ${rec.from_name}, ${rec.campaign_id},
                ${rec.kind}, ${rec.matched_by}, ${rec.subject}, ${rec.snippet}, ${rec.received_at}, ${Date.now()})
        ON CONFLICT (mailbox, gmail_msg_id) DO NOTHING RETURNING id`;
      if (ins.length) {
        await applyEffects(rec, ctx);
        found.push(rec); byKind[rec.kind] = (byKind[rec.kind] || 0) + 1;
      }
      await done();
    } catch (e) { failed++; console.warn(`[REPLIES] ${mailbox}: message ${m.id} skipped this round —`, e.message); }
  });

  // Move the bookmark only when every listed message was dealt with; otherwise the next scan retries.
  if (!failed && !truncated) await set(lastKey, String(startedAt));
  return { mailbox, ok: true, listed: listed.length, checked: fresh.length, found: found.length, byKind, failed, truncated, lastScan: startedAt, items: found };
}

// ── Scan every connected mailbox (one run at a time) ───────────────────────────────────────────
let running = null;
function scanAll() {
  if (!running) running = (async () => {
    await ensure();
    const accounts = await connectedAccounts();
    if (!accounts.length) { await saveStatus({ at: Date.now(), mailboxes: [], reason: "No Gmail mailbox is connected" }); return { ok: false, reason: "Gmail not connected", checked: 0, repliesFound: 0, repliedLeads: [], mailboxes: [] }; }
    const ctx = await buildContext();
    const mailboxes = [], seenBoxes = new Set();
    for (const acc of accounts) {
      try {
        const r = await scanMailbox(acc, ctx);
        if (seenBoxes.has(r.mailbox)) continue;       // the legacy default key and the per-account key can be the same mailbox
        seenBoxes.add(r.mailbox); mailboxes.push(r);
      } catch (e) {
        console.warn(`[REPLIES] mailbox ${acc || "default"} could not be read:`, e.message);
        mailboxes.push({ mailbox: acc ? acc : "default", ok: false, error: e.message, checked: 0, found: 0, items: [] });
      }
    }
    const items = mailboxes.flatMap(m => m.items || []);
    // holds / opt-outs / bounces changed → re-stamp lead.suppression so every screen agrees at once
    if (items.some(i => i.kind !== "auto")) {
      try { const map = await supp.suppressionMap(); await leadstore.mutateAll(async leads => { const r = await supp.applySuppressionOverlay(leads, map); return r.changed ? r.leads : null; }); }
      catch (e) { console.warn("[REPLIES] suppression refresh failed:", e.message); }
    }
    await getSql()`DELETE FROM reply_scanned WHERE at < ${Date.now() - 90 * 86400e3}`.catch(() => {});
    const status = { at: Date.now(), mailboxes: mailboxes.map(({ items: _i, ...m }) => m) };
    await saveStatus(status);
    const people = items.filter(i => i.kind === "reply" || i.kind === "unsubscribe");
    return {
      ok: mailboxes.some(m => m.ok), checked: mailboxes.reduce((n, m) => n + (m.checked || 0), 0),
      repliesFound: people.length, repliedLeads: people.map(i => ({ leadId: i.lead_id, email: i.from_email, name: i.lead_name })),
      found: items.length, byKind: items.reduce((o, i) => { o[i.kind] = (o[i.kind] || 0) + 1; return o; }, {}),
      mailboxes: status.mailboxes,
    };
  })().finally(() => { running = null; });
  return running;
}

const saveStatus = s => set("replies:status", JSON.stringify(s)).catch(() => {});
async function lastStatus() { try { const v = await get("replies:status"); return v ? JSON.parse(v) : null; } catch { return null; } }

// ── Reading (Replies page) ─────────────────────────────────────────────────────────────────────
// scope = user id whose replies to show; all = true → every user's (admin).
async function listReplies({ scope, all, kind, campaignId, q, from, to, handled, limit = 100, offset = 0 }) {
  await ensure();
  const sql = getSql();
  const like = q ? `%${String(q).trim().toLowerCase().replace(/[%_\\]/g, "\\$&")}%` : null;
  const base = sql`
    FROM replies r LEFT JOIN campaigns c ON c.id = r.campaign_id
    WHERE ${all ? sql`true` : sql`r.user_id = ${scope}`}
      ${campaignId ? sql`AND r.campaign_id = ${campaignId}` : sql``}
      ${from ? sql`AND r.received_at >= ${Number(from)}` : sql``}
      ${to ? sql`AND r.received_at <= ${Number(to)}` : sql``}
      ${handled === true ? sql`AND r.handled = true` : handled === false ? sql`AND coalesce(r.handled, false) = false` : sql``}
      ${like ? sql`AND (lower(r.lead_email) LIKE ${like} OR lower(r.from_email) LIKE ${like} OR lower(coalesce(r.lead_name, '')) LIKE ${like} OR lower(coalesce(r.lead_company, '')) LIKE ${like} OR lower(coalesce(r.subject, '')) LIKE ${like} OR lower(coalesce(r.snippet, '')) LIKE ${like})` : sql``}`;
  const k = KINDS.includes(kind) ? kind : null;
  const [rows, counts, camps] = await Promise.all([
    sql`SELECT r.*, c.name AS campaign_name ${base} ${k ? sql`AND r.kind = ${k}` : sql``} ORDER BY r.received_at DESC NULLS LAST, r.id DESC LIMIT ${Math.min(500, Math.max(1, Number(limit) || 100))} OFFSET ${Math.max(0, Number(offset) || 0)}`,
    sql`SELECT r.kind, count(*)::int AS n ${base} GROUP BY r.kind`,
    sql`SELECT r.campaign_id AS id, max(c.name) AS name, count(*)::int AS n FROM replies r LEFT JOIN campaigns c ON c.id = r.campaign_id WHERE ${all ? sql`true` : sql`r.user_id = ${scope}`} AND r.campaign_id IS NOT NULL GROUP BY r.campaign_id ORDER BY max(r.received_at) DESC LIMIT 200`,
  ]);
  const byKind = Object.fromEntries(KINDS.map(x => [x, 0]));
  for (const r of counts) byKind[r.kind] = r.n;
  return {
    replies: rows.map(r => ({ ...r, received_at: Number(r.received_at) || null, created_at: Number(r.created_at) || null, handled_at: Number(r.handled_at) || null,
      gmailUrl: r.thread_id ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(r.mailbox)}#all/${r.thread_id}` : null })),
    counts: byKind, total: k ? byKind[k] : Object.values(byKind).reduce((a, b) => a + b, 0),
    campaigns: camps.map(c => ({ id: c.id, name: c.name || c.id, n: c.n })),
    status: await lastStatus(),
  };
}

async function getReply(id) { await ensure(); const r = await getSql()`SELECT * FROM replies WHERE id = ${Number(id) || 0}`; return r[0] || null; }
async function markHandled(ids, handled, by, outcome) {
  await ensure();
  const list = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Boolean);
  if (!list.length) return 0;
  const r = await getSql()`UPDATE replies SET handled = ${!!handled}, handled_by = ${handled ? by || null : null}, handled_at = ${handled ? Date.now() : null}, outcome = ${handled ? outcome || null : null} WHERE id = ANY(${list}) RETURNING id`;
  return r.length;
}

module.exports = { ensure, recordSent, scanAll, listReplies, getReply, markHandled, lastStatus, classify, ownWords, parseFrom, KINDS, KEEP_STAGE };
