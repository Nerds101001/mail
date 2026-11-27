// api/data.js — holds, exclusion report, search, complete exports, daily allowance, saved views.
// Every route needs a logged-in user (strict session lookup — no token = 401).
//
//   GET    /api/data?type=holds                      → holds on this user's contacts (admin: all)
//   POST   /api/data?type=holds   {leadIds|emails, holdType: closure|conversation, reason}
//   DELETE /api/data?type=holds   {email, holdType}
//   GET    /api/data?type=suppression                → every suppressed address among this user's leads, with reasons
//   GET    /api/data?type=allowance                  → per sender: daily cap, used in last 24 h, remaining
//   GET    /api/data?type=search&q=&mode=            → leads + opt-outs + holds + send history for an email / domain / company
//   POST   /api/data?type=export  {ids?}             → { files: [{name, csv}] }  leads + unsubscribes + holds/exclusions
//   GET    /api/data?type=campaign-report&id=        → one campaign's delivery + engagement numbers
//   GET/POST/DELETE /api/data?type=views             → saved search / filter views
//   GET    /api/data?type=replies&kind=&campaign=&q=&from=&to=&handled=   → replies found in the mailboxes (+ counts per kind, last scan)
//   POST   /api/data?type=replies {action: scan | handled | interested | not-interested | hold, id | ids}

const { getSql } = require("./_db");
const { sessionUserId } = require("./_signature");
const leadstore = require("./_leadstore");
const supp = require("./_suppression");
const sendcap = require("./_sendcap");
const { listOptOuts, ensureOptOutTable } = require("./_optout");
const { strictGet, strictSet } = require("./_redis");

// Mailbox providers shared by unrelated people: the domain says nothing about the business.
const SHARED_DOMAINS = new Set(["gmail.com", "googlemail.com", "yahoo.com", "yahoo.in", "yahoo.co.in", "yahoo.co.uk", "ymail.com", "rocketmail.com",
  "outlook.com", "hotmail.com", "hotmail.co.uk", "live.com", "live.co.uk", "msn.com", "icloud.com", "me.com", "mac.com", "aol.com", "protonmail.com", "proton.me",
  "zoho.com", "rediffmail.com", "mail.com", "gmx.com", "gmx.co.uk", "tutanota.com", "fastmail.com", "btinternet.com", "sky.com", "virginmedia.com", "talktalk.net", "ntlworld.com", "blueyonder.co.uk"]);

const norm = s => String(s == null ? "" : s).trim().toLowerCase();
const domainOf = e => norm(e).split("@")[1] || "";
const ist = ms => { const n = Number(ms); if (!n) return ""; return new Date(n + 5.5 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " "); };
const istIso = s => { if (!s) return ""; const t = Date.parse(s); return Number.isFinite(t) ? ist(t) : String(s); };
const cell = v => { const s = v == null ? "" : String(v); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const csv = (head, rows) => "﻿" + [head, ...rows].map(r => r.map(cell).join(",")).join("\r\n") + "\r\n";

async function whoIs(req) {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim() || String(req.query.token || "");
  const userId = await sessionUserId(token);
  if (!userId) return null;
  let isAdmin = userId === "admin";
  if (!isAdmin) { try { const r = await getSql()`SELECT role FROM sessions WHERE token = ${token} AND expires_at > ${Date.now()} LIMIT 1`; isAdmin = !!r.length && r[0].role === "admin"; } catch {} }
  // an admin looking at another user's data ("Viewing as") works on that user's lists
  const scope = isAdmin && req.query.viewAs ? String(req.query.viewAs) : userId;
  return { userId, isAdmin, scope };
}

// Re-stamp lead.suppression in every list after holds changed, so all screens agree at once.
async function refreshSuppression() {
  const map = await supp.suppressionMap();
  await leadstore.mutateAll(async leads => { const r = await supp.applySuppressionOverlay(leads, map); return r.changed ? r.leads : null; });
}

module.exports = async (req, res) => {
  if (req.method === "OPTIONS") return res.status(200).end();
  const me = await whoIs(req);
  if (!me) return res.status(401).json({ error: "Login required" });
  const { type } = req.query;
  const sql = getSql();
  const myKey = leadstore.keyFor(me.scope);
  const myLeads = async () => { const a = await strictGet(myKey, []); return Array.isArray(a) ? a : []; };

  try {
    // ── HOLDS ─────────────────────────────────────────────────────────────────────────────────
    if (type === "holds") {
      if (req.method === "GET") {
        let holds = await supp.listHolds({ userId: me.scope, isAdmin: true });
        if (!(me.isAdmin && !req.query.viewAs)) {
          const mine = new Set((await myLeads()).map(l => norm(l && l.email)));
          holds = holds.filter(h => mine.has(norm(h.email)));
        }
        return res.json({ holds });
      }
      if (req.method === "POST") {
        const { leadIds, emails, holdType, reason } = req.body || {};
        if (!supp.HOLD_TYPES.includes(holdType)) return res.status(400).json({ error: "holdType must be closure or conversation" });
        const leads = await myLeads();
        const byId = new Map(leads.filter(Boolean).map(l => [l.id, l]));
        const byEmail = new Map(leads.filter(l => l && l.email).map(l => [norm(l.email), l]));
        const targets = [];
        for (const id of Array.isArray(leadIds) ? leadIds : []) { const l = byId.get(id); if (l && l.email) targets.push(l); }
        for (const e of Array.isArray(emails) ? emails : []) { const l = byEmail.get(norm(e)); targets.push(l || { email: e }); }
        if (!targets.length) return res.status(400).json({ error: "No contact with an email address was given" });
        let added = 0;
        for (const l of targets) { await supp.addHold({ email: l.email, type: holdType, reason, leadId: l.id, userId: me.scope, name: l.name, company: l.company, by: me.userId }); added++; }
        await refreshSuppression();
        console.log(`⏸ [HOLD] ${added} address(es) put on ${holdType} hold by ${me.userId}${reason ? " — " + String(reason).slice(0, 80) : ""}`);
        return res.json({ ok: true, added });
      }
      if (req.method === "DELETE") {
        const { email, holdType } = req.body || {};
        if (!email || !supp.HOLD_TYPES.includes(holdType)) return res.status(400).json({ error: "email and holdType are required" });
        if (!me.isAdmin) { const mine = new Set((await myLeads()).map(l => norm(l && l.email))); if (!mine.has(norm(email))) return res.status(403).json({ error: "Not your contact" }); }
        const removed = await supp.removeHold(email, holdType);
        await refreshSuppression();
        console.log(`▶ [HOLD] ${holdType} hold released for ${norm(email)} by ${me.userId}`);
        return res.json({ ok: true, removed });
      }
      return res.status(405).json({ error: "Method not allowed" });
    }

    // ── SUPPRESSION REPORT (reasons for every suppressed lead of this user) ────────────────────
    if (type === "suppression") {
      const map = await supp.suppressionMap();
      const out = [];
      for (const l of await myLeads()) {
        if (!l || !l.email) continue;
        const flags = map.get(norm(l.email));
        if (flags) out.push({ leadId: l.id, email: l.email, name: l.name || "", company: l.company || "", group: l.group || "", deleted: !!l.deleted, flags });
      }
      return res.json({ suppressed: out, labels: supp.LABEL, generatedAt: Date.now() });
    }

    // ── DAILY ALLOWANCE per sender (server-enforced cap — see _sendcap.js) ─────────────────────
    if (type === "allowance") {
      const key = me.scope === "admin" ? "crm:profiles" : `crm:profiles:${me.scope}`;
      const profiles = await strictGet(key, []);
      const senders = (Array.isArray(profiles) ? profiles : []).filter(p => p && (p.user || p.email)).map(p => ({ sender: p.user || p.email, type: p.type, name: p.name || "", active: p.active !== false }));
      const rows = await sendcap.allowance(senders);
      return res.json({ senders: rows.map((r, i) => ({ ...r, name: senders[i].name, type: senders[i].type, active: senders[i].active })), windowHours: 24, generatedAt: Date.now() });
    }

    // ── SEARCH: one email / one domain / one company, across everything ────────────────────────
    if (type === "search") {
      const q = norm(req.query.q).replace(/^@/, "");
      if (q.length < 2) return res.status(400).json({ error: "Type at least 2 characters" });
      let mode = String(req.query.mode || "auto");
      if (mode === "auto") mode = q.includes("@") ? "email" : /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(q) ? "domain" : "company";
      const partial = req.query.match === "contains";
      if (mode === "domain" && SHARED_DOMAINS.has(q))
        return res.json({ mode, q, sharedProvider: true, message: `${q} is a shared mailbox provider — addresses there belong to unrelated people, so they are not grouped as one business. Search the exact email address or the company name instead.`, leads: [], optOuts: [], holds: [], sends: [] });

      const hitEmail = e => { const lc = norm(e); return mode === "email" ? (partial ? lc.includes(q) : lc === q) : mode === "domain" ? domainOf(lc) === q : false; };
      const hitCompany = c => { const lc = norm(c); return mode === "company" && lc && (partial ? lc.includes(q) : lc === q); };
      const lists = me.isAdmin && !req.query.viewAs ? await leadstore.readAll() : [{ key: myKey, userId: me.scope, leads: await myLeads() }];
      const smap = await supp.suppressionMap();    // flags straight from the tables — never from a possibly stale stored copy
      const leads = [];
      for (const st of lists) for (const l of st.leads) {
        if (!l) continue;
        if (hitEmail(l.email) || hitCompany(l.company))
          leads.push({ id: l.id, name: l.name || "", email: l.email || "", company: l.company || "", group: l.group || "", originalGroup: l.originalGroup != null ? l.originalGroup : (l.group || ""),
            status: l.status || "", pipelineStage: l.pipelineStage || "", suppression: (smap.get(norm(l.email)) || []).map(x => x.type), deleted: !!l.deleted, owner: st.userId, changedAt: l._at || null });
      }
      // a company search also follows the business's own domain(s) — never a shared provider
      const domains = [...new Set(leads.map(l => domainOf(l.email)).filter(d => d && !SHARED_DOMAINS.has(d)))];
      const emails = [...new Set(leads.map(l => norm(l.email)).filter(Boolean))];
      if (!emails.length) emails.push("");          // ANY() needs a non-empty text array

      await ensureOptOutTable(); await supp.ensure();
      const like = partial ? `%${q}%` : q;
      const optOuts = mode === "email"
        ? (partial ? await sql`SELECT * FROM opt_outs WHERE email_lc LIKE ${like} LIMIT 300` : await sql`SELECT * FROM opt_outs WHERE email_lc = ${q}`)
        : mode === "domain" ? await sql`SELECT * FROM opt_outs WHERE email_lc LIKE ${"%@" + q} LIMIT 300`
        : await sql`SELECT * FROM opt_outs WHERE lower(trim(coalesce(company, ''))) LIKE ${like} OR email_lc = ANY(${emails}) LIMIT 300`;
      const holds = mode === "email"
        ? (partial ? await sql`SELECT * FROM lead_holds WHERE email_lc LIKE ${like} LIMIT 300` : await sql`SELECT * FROM lead_holds WHERE email_lc = ${q}`)
        : mode === "domain" ? await sql`SELECT * FROM lead_holds WHERE email_lc LIKE ${"%@" + q} LIMIT 300`
        : await sql`SELECT * FROM lead_holds WHERE lower(trim(coalesce(company, ''))) LIKE ${like} OR email_lc = ANY(${emails}) LIMIT 300`;
      const scopeAll = me.isAdmin && !req.query.viewAs;
      const sendsWhere = mode === "email" ? (partial ? sql`lower(cl.lead_email) LIKE ${like}` : sql`lower(trim(cl.lead_email)) = ${q}`)
        : mode === "domain" ? sql`lower(cl.lead_email) LIKE ${"%@" + q}`
        : sql`(lower(trim(coalesce(cl.lead_company, ''))) LIKE ${like} OR lower(trim(cl.lead_email)) = ANY(${emails}))`;
      const sends = await sql`
        SELECT cl.campaign_id, c.name AS campaign, cl.lead_id, cl.lead_name, cl.lead_email, cl.lead_company, cl.status, cl.subject, cl.sent_at,
               cl.sender_email, cl.failure_reason, cl.interest_action
        FROM campaign_leads cl LEFT JOIN campaigns c ON c.id = cl.campaign_id
        WHERE ${sendsWhere} AND (${scopeAll}::boolean OR coalesce(cl.user_id, c.user_id) = ${me.scope})
        ORDER BY cl.sent_at DESC NULLS LAST LIMIT 500`.catch(() => []);
      return res.json({
        mode, q, partial, domains,
        leads,
        optOuts: optOuts.map(o => ({ email: o.email, name: o.name || "", company: o.company || "", source: o.source || "", at: Number(o.created_at) })),
        holds: holds.map(h => ({ email: h.email, name: h.name || "", company: h.company || "", type: h.type, reason: h.reason || "", at: Number(h.created_at) })),
        sends: sends.map(s => ({ campaignId: s.campaign_id, campaign: s.campaign || "(deleted campaign)", leadId: s.lead_id, name: s.lead_name || "", email: s.lead_email || "", company: s.lead_company || "",
          status: s.status, subject: s.subject || "", sentAt: s.sent_at ? Number(s.sent_at) : null, sender: s.sender_email || "", failureReason: s.failure_reason || "", interest: s.interest_action || "" })),
      });
    }

    // ── EXPORT: leads + central unsubscribe list + hold/exclusion records, as three CSV files ───
    if (type === "export" && req.method === "POST") {
      const ids = Array.isArray(req.body && req.body.ids) && req.body.ids.length ? new Set(req.body.ids.map(String)) : null;
      const all = (await myLeads()).filter(Boolean);
      const leads = ids ? all.filter(l => ids.has(String(l.id))) : all;
      const leadIds = leads.map(l => String(l.id));
      const map = await supp.suppressionMap();

      const agg = new Map();
      if (leadIds.length) {
        const rows = await sql`
          SELECT cl.lead_id, count(*) FILTER (WHERE cl.status IN ('SENT','REPLIED'))::int AS sent, max(cl.sent_at) FILTER (WHERE cl.status IN ('SENT','REPLIED')) AS last_sent,
                 (array_agg(c.name ORDER BY cl.sent_at DESC NULLS LAST))[1] AS last_campaign, count(DISTINCT cl.campaign_id)::int AS campaigns
          FROM campaign_leads cl LEFT JOIN campaigns c ON c.id = cl.campaign_id
          WHERE cl.lead_id = ANY(${leadIds}) GROUP BY cl.lead_id`.catch(() => []);
        for (const r of rows) agg.set(String(r.lead_id), r);
      }
      const trk = new Map();
      if (leadIds.length) for (const r of await sql`SELECT lead_id, opens, clicks FROM simple_tracking WHERE lead_id = ANY(${leadIds})`.catch(() => [])) trk.set(String(r.lead_id), r);

      const stamp = ist(Date.now()).replace(/[: ]/g, "-");
      const leadCsv = csv(
        ["lead_id", "name", "email", "company", "phone", "role", "category", "tags", "original_batch", "original_batch_is_recorded", "current_group", "status", "pipeline_stage",
         "do_not_mail_reasons", "created_at_ist", "last_changed_at_ist", "group_changed_at_ist", "emails_sent", "campaigns", "last_sent_at_ist", "last_campaign", "opens", "clicks", "in_trash", "notes"],
        leads.map(l => { const a = agg.get(String(l.id)) || {}, t = trk.get(String(l.id)) || {};
          return [l.id, l.name, l.email, l.company, l.phone, l.role, l.category, (l.tags || []).join("; "),
            l.originalGroup != null ? l.originalGroup : (l.group || ""), l.originalGroup != null ? "yes" : "no (never moved since tracking began — same as current group)", l.group || "", l.status, l.pipelineStage,
            (map.get(norm(l.email)) || []).map(f => supp.LABEL[f.type] || f.type).join("; "), istIso(l.createdAt), ist(l._at), istIso(l.groupChangedAt),
            a.sent || 0, a.campaigns || 0, ist(a.last_sent), a.last_campaign || "", t.opens || 0, t.clicks || 0, l.deleted ? "yes" : "no", l.notes || ""]; }));

      const myEmails = new Set(all.map(l => norm(l.email)).filter(Boolean));
      const byEmail = new Map(all.filter(l => l.email).map(l => [norm(l.email), l]));
      const scopeAll = me.isAdmin && !req.query.viewAs;
      const outs = (await listOptOuts({ userId: me.scope, isAdmin: true })).filter(o => scopeAll || myEmails.has(norm(o.email)));
      const unsubCsv = csv(["email", "name", "company", "opted_out_at_ist", "source", "lead_id"],
        outs.map(o => [o.email, o.name, o.company, ist(o.unsubscribedAt), o.source, o.id]));

      const exRows = [];
      for (const [lc, flags] of map) {
        if (!scopeAll && !myEmails.has(lc)) continue;
        const l = byEmail.get(lc) || {};
        for (const f of flags) exRows.push([l.email || lc, supp.LABEL[f.type] || f.type, f.type, f.reason, ist(f.at), f.source, l.id || "", l.name || "", l.company || "",
          l.originalGroup != null ? l.originalGroup : (l.group || ""), l.group || ""]);
      }
      const holdCsv = csv(["email", "reason", "reason_code", "detail", "since_ist", "recorded_by", "lead_id", "name", "company", "original_batch", "current_group"], exRows);

      return res.json({ generatedAt: Date.now(), counts: { leads: leads.length, unsubscribes: outs.length, exclusions: exRows.length }, files: [
        { name: `leads-${ids ? "filtered" : "all"}-${stamp}.csv`, csv: leadCsv },
        { name: `unsubscribe-list-${stamp}.csv`, csv: unsubCsv },
        { name: `holds-and-exclusions-${stamp}.csv`, csv: holdCsv },
      ] });
    }

    // ── ONE campaign: honest delivery + engagement numbers (see _report.js) ────────────────────
    if (type === "campaign-report") {
      const id = String(req.query.id || "");
      if (!id) return res.status(400).json({ error: "Missing id" });
      const rows = await require("./_report").campaignStats({ userId: me.scope, isAdmin: me.isAdmin, campaignId: id });
      if (!rows.length) return res.status(404).json({ error: "Campaign not found" });
      const skipReasons = await sql`SELECT coalesce(NULLIF(failure_reason, ''), 'not given') AS reason, count(*)::int AS n FROM campaign_leads WHERE campaign_id = ${id} AND status = 'SKIPPED' GROUP BY 1 ORDER BY n DESC`.catch(() => []);
      return res.json({ report: rows[0], skipReasons, generatedAt: Date.now() });
    }

    // ── SAVED VIEWS ───────────────────────────────────────────────────────────────────────────
    if (type === "views") {
      const key = `crm:views:${me.userId}`;
      const views = await strictGet(key, []);
      const list = Array.isArray(views) ? views : [];
      if (req.method === "GET") return res.json({ views: list });
      if (req.method === "POST") {
        const { name, page, state } = req.body || {};
        if (!name || !page || typeof state !== "object") return res.status(400).json({ error: "name, page and state are required" });
        const v = { id: `view_${Date.now()}`, name: String(name).slice(0, 80), page: String(page).slice(0, 40), state, createdAt: Date.now() };
        const next = [v, ...list.filter(x => !(x.page === v.page && norm(x.name) === norm(v.name)))].slice(0, 100);
        await strictSet(key, next);
        return res.json({ ok: true, view: v, views: next });
      }
      if (req.method === "DELETE") {
        const id = String((req.body && req.body.id) || req.query.id || "");
        const next = list.filter(x => x.id !== id);
        await strictSet(key, next);
        return res.json({ ok: true, views: next });
      }
      return res.status(405).json({ error: "Method not allowed" });
    }

    // ── REPLIES ───────────────────────────────────────────────────────────────────────────────
    if (type === "replies") {
      const replies = require("./_replies");
      const all = me.isAdmin && !req.query.viewAs;
      if (req.method === "GET") {
        const h = req.query.handled;
        return res.json(await replies.listReplies({ scope: me.scope, all, kind: req.query.kind, campaignId: req.query.campaign, q: req.query.q, from: req.query.from, to: req.query.to,
          handled: h === "1" ? true : h === "0" ? false : undefined, limit: req.query.limit, offset: req.query.offset }));
      }
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const { action, id, ids, handled } = req.body || {};
      if (action === "scan") return res.json(await replies.scanAll());
      await replies.ensure();
      const wanted = (Array.isArray(ids) ? ids : [id]).map(Number).filter(Boolean);
      if (!wanted.length) return res.status(400).json({ error: "No reply selected" });
      const rows = await sql`SELECT * FROM replies WHERE id = ANY(${wanted})`;
      const mine = rows.filter(r => all || r.user_id === me.scope);
      if (!mine.length) return res.status(404).json({ error: "Reply not found" });
      if (action === "handled") return res.json({ ok: true, updated: await replies.markHandled(mine.map(r => r.id), handled !== false, me.userId, handled !== false ? "done" : null) });

      const r = mine[0];
      const key = leadstore.keyFor(r.user_id);
      const stamp = new Date().toISOString();
      if (action === "interested") {
        const { isOptedOut } = require("./_optout");
        if (r.lead_email && await isOptedOut(r.lead_email)) return res.status(409).json({ error: "This contact has opted out — restore them on the Interests page first" });
        if (r.lead_id) await leadstore.patchLeadById(key, r.lead_id, l => (l.status === "UNSUBSCRIBED" || l.pipelineStage === "UNSUBSCRIBED") ? l
          : { ...l, pipelineStage: "DEMO", notes: (l.notes || "") + `\n[${stamp}] Marked Interested from their reply` });
        await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS interest_action TEXT`.catch(() => {});
        if (r.lead_id && r.campaign_id) await sql`UPDATE campaign_leads SET interest_action = 'demo' WHERE lead_id = ${r.lead_id} AND campaign_id = ${r.campaign_id}`;
        await replies.markHandled([r.id], true, me.userId, "interested");
        return res.json({ ok: true, outcome: "interested" });
      }
      if (action === "not-interested") {
        if (!r.lead_email) return res.status(400).json({ error: "This reply has no lead address" });
        await require("./_optout").optOut({ email: r.lead_email, leadId: r.lead_id, campaignId: r.campaign_id, userId: r.user_id, name: r.lead_name, company: r.lead_company, source: "reply-not-interested" });
        await refreshSuppression();
        await replies.markHandled([r.id], true, me.userId, "not-interested");
        return res.json({ ok: true, outcome: "not-interested" });
      }
      if (action === "hold") {
        if (!r.lead_email) return res.status(400).json({ error: "This reply has no lead address" });
        await supp.addHold({ email: r.lead_email, type: "conversation", reason: "Put on hold from the Replies page", leadId: r.lead_id, userId: r.user_id, name: r.lead_name, company: r.lead_company, by: me.userId });
        await refreshSuppression();
        await replies.markHandled([r.id], true, me.userId, "hold");
        return res.json({ ok: true, outcome: "hold" });
      }
      return res.status(400).json({ error: "Unknown action" });
    }

    return res.status(400).json({ error: "Use ?type=holds | suppression | allowance | search | export | views | replies" });
  } catch (e) {
    console.error(`[DATA] ${type} failed:`, e.message);
    return res.status(500).json({ error: e.message });
  }
};

module.exports.SHARED_DOMAINS = SHARED_DOMAINS;
