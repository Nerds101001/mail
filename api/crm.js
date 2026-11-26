// api/crm.js — Unified CRM data + Campaign history
// All data is namespaced by userId so each user sees only their own data
// Admin (userId=admin) can see all users' data

const { get, set, strictGet, strictSet } = require("./_redis");
const { getSql } = require("./_db");
const { ensureRetryColumns } = require("./_retry");
const { applyOptOuts, registerManualOptOuts } = require("./_optout");
const { applyFailedOverlay } = require("./_sendable");
const leadstore = require("./_leadstore");
const { applySuppressionOverlay } = require("./_suppression");
const sendcap = require("./_sendcap");

// Fields only the server sets on a lead (a browser copy can never change or drop them):
//   originalGroup   the batch/group the lead was first put in (kept when it is moved later)
//   groupChangedAt  when it last moved to another group
//   createdAt       when it was first stored
function stampLead(L, cur, nowIso) {
  if (!cur) return { ...L, originalGroup: L.originalGroup != null ? L.originalGroup : (L.group || ""), createdAt: L.createdAt || nowIso };
  const out = { ...L };
  for (const k of ["originalGroup", "groupChangedAt", "createdAt"]) { if (cur[k] !== undefined) out[k] = cur[k]; else delete out[k]; }
  if ((L.group || "") !== (cur.group || "")) {
    if (out.originalGroup === undefined) out.originalGroup = cur.group || "";
    out.groupChangedAt = nowIso;
  }
  return out;
}

// ── Helpers ───────────────────────────────────────────────────────────────────
// safeGet/safeSet swallow database errors: fine for display-only reads, NOT for anything that
// reads a list, changes it and writes it back (a hiccup would look like "empty list" and the
// write-back would erase the real data). Those paths use strictGet/strictSet + dbFail below.
async function safeGet(key, fallback) {
  try { const v = await get(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
}
async function safeSet(key, value) {
  try { await set(key, JSON.stringify(value)); } catch(e) {}
}
// A database error on a read-modify-write path: change nothing, tell the caller the truth.
function dbFail(res, e) {
  console.error("[CRM] database error — request refused, nothing was changed:", e && e.message);
  return res.status(500).json({ success: false, error: "Database temporarily unavailable — nothing was changed. Please try again." });
}

function sanitizeProfiles(profiles) {
  if (!Array.isArray(profiles)) return profiles;
  return profiles.map(p => {
    if (p.type === "smtp") { const { pass, ...safe } = p; return { ...safe, hasPass: !!pass }; }
    return p;
  });
}

// Get userId from token (quick lookup)
async function getUserIdFromToken(token) {
  if (!token) return "admin";
  if (/^sess_\d+_[a-z0-9]+$/.test(token) && token.length < 40) return "admin";
  try {
    const sql = getSql();
    const rows = await sql`SELECT user_id FROM sessions WHERE token = ${token} AND expires_at > ${Date.now()} LIMIT 1`;
    return rows[0]?.user_id || "admin";
  } catch { return "admin"; }
}

// Namespace key by user
function ns(key, userId) {
  if (!userId || userId === "admin") return key;
  return `${key}:${userId}`;
}

module.exports = async (req, res) => {
  if (req.method === "OPTIONS") return res.status(200).end();
  const { type, id } = req.query;

  // ── TEMP DIAGNOSTIC — remove after investigation ──────────────────────
  if (type === "diag" && req.query.key === "diag_check_2024") {
    const dbUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!dbUrl) return res.json({ ok: false, error: "No DATABASE_URL or POSTGRES_URL set", env_keys: Object.keys(process.env).filter(k => k.includes("DATABASE") || k.includes("POSTGRES") || k.includes("NEON")) });
    try {
      const sqlD = getSql();
      const tables = await sqlD`SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`;
      const kvCount = await sqlD`SELECT COUNT(*) as cnt FROM kv_store`.catch(() => [{ cnt: "TABLE_MISSING" }]);
      const kvKeys = await sqlD`SELECT key, LENGTH(value) as bytes FROM kv_store ORDER BY key LIMIT 100`.catch(() => []);
      const activeSessions = await sqlD`SELECT COUNT(*) as cnt FROM sessions WHERE expires_at > ${Date.now()}`.catch(() => [{ cnt: "TABLE_MISSING" }]);
      const campaignCount = await sqlD`SELECT COUNT(*) as cnt FROM campaign_leads`.catch(() => [{ cnt: "TABLE_MISSING" }]);
      return res.json({
        ok: true,
        db_url_host: dbUrl.match(/@([^/]+)\//)?.[1] || "unknown",
        tables: tables.map(t => t.tablename),
        kv_total_rows: kvCount[0]?.cnt,
        kv_keys: kvKeys.map(r => ({ key: r.key, bytes: r.bytes })),
        active_sessions: activeSessions[0]?.cnt,
        campaign_leads_total: campaignCount[0]?.cnt,
        ts: new Date().toISOString()
      });
    } catch(e) { return res.json({ ok: false, error: e.message }); }
  }
  // ── END TEMP DIAGNOSTIC ───────────────────────────────────────────────

  // Get userId from Authorization header or query param
  const token = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
  let userId = await getUserIdFromToken(token);

  // Admin can view any user's data by passing ?viewAs=userId
  if (userId === "admin" && req.query.viewAs && req.query.viewAs !== "admin") {
    userId = req.query.viewAs;
  }

  // ── LOAD ALL ─────────────────────────────────────────────────────────
  if (type === "load" && req.method === "GET") {
    // Strict reads: if the database fails we answer 500 (the UI then keeps what it already shows).
    // Answering "empty lists" would let the UI auto-save those empties over the real data.
    let leadsRaw, settings, activity, clients, deals, apikey, profiles, leadsRev;
    try {
      // Revision BEFORE the list: if a write lands in between, this tab only believes it is older
      // than it is — the safe direction for the merge on save (see _leadstore.js).
      leadsRev = await leadstore.getRev(ns("crm:leads", userId));
      [leadsRaw, settings, activity, clients, deals, apikey, profiles] = await Promise.all([
        strictGet(ns("crm:leads", userId), []),
        strictGet("crm:settings", {}),           // settings are global
        strictGet(ns("crm:activity", userId), []),
        strictGet(ns("crm:clients", userId), []),
        strictGet(ns("crm:deals", userId), []),
        strictGet("crm:apikey", null),
        strictGet(ns("crm:profiles", userId), []),   // profiles are per-user (own email credentials)
      ]);
    } catch (e) { return dbFail(res, e); }
    const mergedSettings = apikey ? { ...settings, openaiKey: apikey } : settings;

    // ── Auto-sync pipeline stages from tracking data ───────────────────
    // Reads opens/clicks from simple_tracking and upgrades stages:
    //   COLD → CONTACTED (done client-side on send)
    //   CONTACTED → OPENED  (first open recorded)
    //   OPENED/CONTACTED → HOT (2+ opens OR 1+ clicks)
    // Never downgrades — terminal stages (WON/LOST/DEMO/QUOTED/UNSUBSCRIBED) are never touched.
    let leads = leadsRaw;
    try {
      const sql = getSql();
      const tracking = await sql`SELECT lead_id, opens, clicks FROM simple_tracking WHERE opens > 0 OR clicks > 0`;
      if (tracking.length > 0) {
        const STAGE_ORDER = { COLD:0, CONTACTED:1, OPENED:2, HOT:3 };
        const TERMINAL = new Set(['WON','LOST','UNSUBSCRIBED','DEMO','QUOTED','REPLIED']);
        const trackMap = {};
        tracking.forEach(t => { trackMap[t.lead_id] = { opens: parseInt(t.opens)||0, clicks: parseInt(t.clicks)||0 }; });

        let changed = 0;
        leads = leadsRaw.map(l => {
          const t = trackMap[l.id];
          if (!t) return l;
          const cur = l.pipelineStage || 'COLD';
          if (TERMINAL.has(cur)) return l; // never touch terminal stages

          // Determine what stage tracking data implies
          let implied;
          if (t.opens >= 2 || t.clicks >= 1) implied = 'HOT';
          else if (t.opens === 1) implied = 'OPENED';
          else return l;

          // Only upgrade, never downgrade
          if ((STAGE_ORDER[implied] || 0) > (STAGE_ORDER[cur] || 0)) {
            changed++;
            return { ...l, pipelineStage: implied };
          }
          return l;
        });
        if (changed > 0) console.log(`✅ [CRM LOAD] Auto-upgraded ${changed} lead pipeline stages from tracking`);
      }
    } catch(e) {
      console.warn('⚠ [CRM LOAD] Pipeline sync skipped:', e.message);
      leads = leadsRaw; // fallback to raw if tracking query fails
    }

    // ── Opt-outs are authoritative: show opted-out addresses as UNSUBSCRIBED even if the stored
    //    lead record is out of date (see _optout.js). Display only — never blocks the load.
    try { leads = (await applyOptOuts(leads)).leads; }
    catch (e) { console.warn('⚠ [CRM LOAD] opt-out overlay skipped:', e.message); }
    // Addresses whose e-mail once failed/bounced show FAILED/BOUNCED (never mailed again — _sendable.js).
    try { leads = (await applyFailedOverlay(leads)).leads; }
    catch (e) { console.warn('⚠ [CRM LOAD] failed-send overlay skipped:', e.message); }
    // One flag per reason an address must not be mailed (opt-out / bounce / failed / closure hold /
    // active conversation) → lead.suppression, shown as badges everywhere (see _suppression.js).
    try { leads = (await applySuppressionOverlay(leads)).leads; }
    catch (e) { console.warn('⚠ [CRM LOAD] suppression overlay skipped:', e.message); }

    // ── Data cleanup (name + company) ────────────────────────────────────
    // Fixes leads stored before the enrichLead guards were added.
    // Runs on every load but only writes back when something is actually dirty.
    const BLANK_NAMES = new Set([
      'na','n/a','n.a','n.a.','none','null','nil','unknown',
      '-','--','---','?','name','no name','noname','test','n a'
    ]);
    // Free email provider domain prefixes whose name was auto-uppercased into company
    const FREE_PREFIXES = new Set([
      'gmail','yahoo','outlook','hotmail','icloud','aol','live',
      'protonmail','proton','zoho','ymail','rediffmail','mail',
      'gmx','tutanota','fastmail'
    ]);
    const FREE_DOMAINS_SET = new Set([
      'gmail.com','yahoo.com','yahoo.in','yahoo.co.in','outlook.com','hotmail.com',
      'icloud.com','aol.com','live.com','protonmail.com','proton.me','zoho.com',
      'ymail.com','rediffmail.com','mail.com','gmx.com','tutanota.com','fastmail.com'
    ]);

    let leadsDirty = false;
    const cleanLead = l => {
      if (!l || typeof l !== 'object') return l;
      // a null / non-text name, company or email must not crash the whole load
      let name    = typeof l.name    === 'string' ? l.name    : '';
      let company = typeof l.company === 'string' ? l.company : '';
      let email   = typeof l.email   === 'string' ? l.email   : '';
      let changed = false;

      // Fix name: clear any placeholder value
      const trimName = name.trim();
      if (trimName && (BLANK_NAMES.has(trimName.toLowerCase()) || trimName.length < 2)) {
        name = ''; changed = true;
      }

      // Fix company: clear if it's just the domain prefix of a free email provider
      if (company && email) {
        const domain = (email.toLowerCase().split('@')[1] || '').trim();
        const compLower = company.trim().toLowerCase();
        if (FREE_DOMAINS_SET.has(domain) && FREE_PREFIXES.has(compLower)) {
          company = ''; changed = true;
        }
      }

      if (changed) { leadsDirty = true; return { ...l, name, company }; }
      return l;
    };
    leads = leads.map(cleanLead);

    if (leadsDirty) {
      // persist the clean-up on the CURRENT stored list, under the lock — never write this request's
      // (already slightly old) copy back over it
      await leadstore.mutate(ns("crm:leads", userId), cur => cur.map(cleanLead)).catch(e => console.warn('⚠ [CRM LOAD] clean-up not saved:', e.message));
      console.log(`✅ [CRM LOAD] Cleaned bad names/companies for user ${userId}`);
    }

    return res.json({ leads, leadsRev, profiles, settings: mergedSettings, activity, clients, deals });
  }

  // ── LEADS BY IDs (used by campaignRunner resume to re-hydrate compact checkpoints) ──
  if (type === "leads_by_ids" && req.method === "GET") {
    const idList = (req.query.ids || "").split(",").filter(Boolean);
    if (!idList.length) return res.json([]);
    const idSet = new Set(idList);
    const allLeads = await safeGet(ns("crm:leads", userId), []);
    return res.json(allLeads.filter(l => idSet.has(String(l.id))));
  }

  // ── SAVE ALL ─────────────────────────────────────────────────────────
  if (type === "save" && req.method === "POST") {
    const { leads, profiles, settings, activity, clients, deals } = req.body;

    // ── AUDIT LOGGING — track every save to catch silent overwrites ──────
    if (leads !== undefined) {
      try {
        const prevLeads = await safeGet(ns("crm:leads", userId), []);
        const prevCount = Array.isArray(prevLeads) ? prevLeads.length : 0;
        const newCount  = Array.isArray(leads) ? leads.length : 0;
        const ip        = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown';
        const ua        = (req.headers['user-agent'] || '').substring(0, 80);
        const diff      = newCount - prevCount;
        const diffStr   = diff >= 0 ? `+${diff}` : `${diff}`;
        const level     = Math.abs(diff) > 50 ? '⚠️ LARGE CHANGE' : 'ℹ️';
        console.log(`${level} [LEADS SAVE] user=${userId} ip=${ip} prev=${prevCount} new=${newCount} diff=${diffStr} ua="${ua}"`);

        // Persist audit record to database for long-term investigation
        try {
          const sql = getSql();
          await sql`CREATE TABLE IF NOT EXISTS lead_save_audit (
            id SERIAL PRIMARY KEY,
            user_id TEXT,
            prev_count INT,
            new_count INT,
            diff INT,
            ip TEXT,
            user_agent TEXT,
            saved_at BIGINT
          )`.catch(()=>{});
          await sql`INSERT INTO lead_save_audit (user_id, prev_count, new_count, diff, ip, user_agent, saved_at)
            VALUES (${userId}, ${prevCount}, ${newCount}, ${diff}, ${ip}, ${ua}, ${Date.now()})`.catch(()=>{});
          // Keep only last 500 audit rows to avoid unbounded growth
          await sql`DELETE FROM lead_save_audit WHERE id NOT IN (SELECT id FROM lead_save_audit ORDER BY saved_at DESC LIMIT 500)`.catch(()=>{});
        } catch(_e) { /* audit DB write is non-blocking */ }
      } catch(_e) { /* audit is non-blocking */ }
    }
    // ── END AUDIT LOGGING ────────────────────────────────────────────────

    // A lead the user moved to UNSUBSCRIBED by hand (Pipeline) becomes a real opt-out, so every
    // send path refuses it — not just the campaign screen. Never blocks the save.
    if (Array.isArray(leads)) {
      try {
        const n = await registerManualOptOuts(leads, userId);
        if (n) console.log(`🚫 [OPT-OUT] ${n} lead(s) set to UNSUBSCRIBED by hand → now blocked from all sending (user=${userId})`);
      } catch (e) { console.warn('⚠ [CRM SAVE] manual opt-out registration skipped:', e.message); }
    }

    // A browser tab holding an OLD copy of the leads must not be able to un-unsubscribe anyone:
    // re-apply the opt-out table to whatever it sends before storing it.
    let leadsToStore = leads;
    if (leads !== undefined) {
      try {
        const o = await applyOptOuts(leads);
        leadsToStore = o.leads;
        if (o.changed) console.log(`🚫 [OPT-OUT] kept ${o.changed} opted-out lead(s) UNSUBSCRIBED in a save from user=${userId}`);
        const f = await applyFailedOverlay(leadsToStore);
        leadsToStore = f.leads;
        if (f.changed) console.log(`✗ [FAILED] kept ${f.changed} failed/bounced address(es) blocked in a save from user=${userId}`);
        leadsToStore = (await applySuppressionOverlay(leadsToStore)).leads;
      } catch (e) { console.warn('⚠ [CRM SAVE] opt-out overlay skipped:', e.message); }
    }

    // LEADS ARE MERGED, NOT REPLACED (see _leadstore.js). The tab says which list revision it loaded
    // (baseRev) and who it is (clientId). A lead added or changed after that — an import in another
    // tab, a stage change by the server, an opt-out — is kept; the tab's own edits are applied.
    let merge = null;
    if (leads !== undefined) {
      if (!Array.isArray(leadsToStore)) return res.status(400).json({ success: false, error: 'leads must be a list' });
      const nowIso = new Date().toISOString();
      try { merge = await leadstore.mergeClientSave(ns("crm:leads", userId), leadsToStore, req.body.baseRev, req.body.clientId, (L, cur) => stampLead(L, cur, nowIso)); }
      catch (e) { return dbFail(res, e); }
      if (merge.keptNewer || merge.keptUnseen || merge.droppedDeleted)
        console.log(`🔀 [LEADS MERGE] user=${userId} kept ${merge.keptUnseen} lead(s) this tab never saw, ${merge.keptNewer} newer version(s), ${merge.droppedDeleted} already-deleted; applied +${merge.added} ~${merge.updated} -${merge.removed}`);
    }
    if (profiles !== undefined) sendcap.forgetCaps();   // a changed "max emails per day" applies at once

    // Strict writes: if any write fails the caller gets a 500 (it used to get {success:true}).
    try {
      await Promise.all([
        profiles !== undefined ? strictSet(ns("crm:profiles", userId), sanitizeProfiles(profiles)) : null, // per-user
        settings !== undefined ? strictSet("crm:settings", (({openaiKey,...s})=>s)(settings||{})) : null,
        settings?.openaiKey    ? strictSet("crm:apikey", settings.openaiKey) : null,
        activity !== undefined ? strictSet(ns("crm:activity", userId), activity) : null,
        clients  !== undefined ? strictSet(ns("crm:clients",  userId), clients) : null,
        deals    !== undefined ? strictSet(ns("crm:deals",    userId), deals) : null,
      ].filter(Boolean));
    } catch (e) { return dbFail(res, e); }
    return res.json({ success: true, ...(merge ? { leadsRev: merge.rev, merge: { added: merge.added, updated: merge.updated, removed: merge.removed, keptNewer: merge.keptNewer, keptUnseen: merge.keptUnseen, droppedDeleted: merge.droppedDeleted } } : {}) });
  }

  // ── CLIENTS ───────────────────────────────────────────────────────────
  if (type === "clients") {
    const key = ns("crm:clients", userId);
    try {
      const clients = await strictGet(key, []);
      if (req.method === "GET") return res.json(clients);
      if (req.method === "POST") {
        const client = { id:"client_"+Date.now(), createdAt:new Date().toISOString(), paymentStatus:"PENDING", renewalStatus:"ACTIVE", ...req.body };
        clients.push(client); await strictSet(key, clients);
        return res.json({ ok:true, client });
      }
      if (req.method === "PUT") {
        const idx = clients.findIndex(c=>c.id===id);
        if (idx===-1) return res.status(404).json({error:"Not found"});
        clients[idx]={...clients[idx],...req.body,id}; await strictSet(key, clients);
        return res.json({ok:true,client:clients[idx]});
      }
      if (req.method === "DELETE") {
        await strictSet(key, clients.filter(c=>c.id!==id));
        return res.json({ok:true});
      }
    } catch (e) { return dbFail(res, e); }
  }

  // ── DEALS ─────────────────────────────────────────────────────────────
  if (type === "deals") {
    const key = ns("crm:deals", userId);
    try {
      const deals = await strictGet(key, []);
      if (req.method === "GET") return res.json(deals);
      if (req.method === "POST") {
        const deal = { id:"deal_"+Date.now(), createdAt:new Date().toISOString(), status:"OPEN", type:"QUOTATION", ...req.body };
        deals.push(deal); await strictSet(key, deals);
        return res.json({ok:true,deal});
      }
      if (req.method === "PUT") {
        const idx = deals.findIndex(d=>d.id===id);
        if (idx===-1) return res.status(404).json({error:"Not found"});
        deals[idx]={...deals[idx],...req.body,id}; await strictSet(key, deals);
        return res.json({ok:true,deal:deals[idx]});
      }
      if (req.method === "DELETE") {
        await strictSet(key, deals.filter(d=>d.id!==id));
        return res.json({ok:true});
      }
    } catch (e) { return dbFail(res, e); }
  }

  // ── CAMPAIGN TEMPLATES ────────────────────────────────────────────────
  // Reusable campaign setups — brief, composer mode, variants, custom email,
  // targeting config, interest buttons, attachments. Stored per-user in
  // kv_store under crm:campaign-templates (namespaced like other CRM data).
  if (type === "campaign-templates") {
    const key = ns("crm:campaign-templates", userId);
    try {
      const templates = await strictGet(key, []);

      if (req.method === "GET") {
        return res.json({ templates });
      }
      if (req.method === "POST") {
        const { name, data } = req.body || {};
        if (!name || !data) return res.status(400).json({ error: "Missing name or data" });
        const tpl = {
          id:        `tpl_${Date.now()}`,
          name:      String(name).slice(0, 120),
          createdAt: new Date().toISOString(),
          data,
        };
        // Replace template with the same name (case-insensitive) — acts as "update"
        const next = templates.filter(t => t.name.toLowerCase() !== tpl.name.toLowerCase());
        next.unshift(tpl);
        await strictSet(key, next.slice(0, 50)); // cap at 50 templates per user
        return res.json({ ok: true, template: tpl });
      }
      if (req.method === "DELETE") {
        if (!id) return res.status(400).json({ error: "Missing id" });
        await strictSet(key, templates.filter(t => t.id !== id));
        return res.json({ ok: true });
      }
      return res.status(405).json({ error: "Method not allowed" });
    } catch (e) { return dbFail(res, e); }
  }

  // ── CAMPAIGNS (history) ───────────────────────────────────────────────
  if (type === "campaigns") {
    try {
      const dbUrl = process.env.POSTGRES_URL || process.env.DATABASE_URL;
      const sql = getSql();

      await sql`CREATE TABLE IF NOT EXISTS campaigns (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, created_at BIGINT, target TEXT, sender TEXT, total_sent INT DEFAULT 0, total_failed INT DEFAULT 0, total_skipped INT DEFAULT 0, stats JSONB DEFAULT '{}', brief JSONB DEFAULT '{}', variants JSONB DEFAULT '[]')`;
      await sql`CREATE TABLE IF NOT EXISTS campaign_leads (id SERIAL PRIMARY KEY, campaign_id TEXT, user_id TEXT, lead_id TEXT, lead_name TEXT, lead_email TEXT, lead_company TEXT, status TEXT DEFAULT 'sent', subject TEXT, body TEXT, sent_at BIGINT, opens INT DEFAULT 0, clicks INT DEFAULT 0, last_open BIGINT, last_click BIGINT, variant_index INT DEFAULT 0)`;
      // Ensure columns exist on existing tables
      await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS brief JSONB DEFAULT '{}'`.catch(()=>{});
      await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS variants JSONB DEFAULT '[]'`.catch(()=>{});
      await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'COMPLETED'`.catch(()=>{});
      await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS scheduled_at BIGINT`.catch(()=>{});
      await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS schedule_config JSONB DEFAULT '{}'`.catch(()=>{});
      await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS is_test BOOLEAN DEFAULT false`.catch(()=>{});   // internal/test sends are labelled, not mixed into real numbers
      await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS subject TEXT`.catch(()=>{});
      await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS body TEXT`.catch(()=>{});
      await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS opens INT DEFAULT 0`.catch(()=>{});
      await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS clicks INT DEFAULT 0`.catch(()=>{});
      await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS last_open BIGINT`.catch(()=>{});
      await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS last_click BIGINT`.catch(()=>{});
      await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS variant_index INT DEFAULT 0`.catch(()=>{});
      // failure_reason / sender_email / attempts / retry_at (next-day retry — see _retry.js)
      await ensureRetryColumns(sql).catch(()=>{});

      if (req.method === "GET" && id) {
        const [camp] = await sql`SELECT * FROM campaigns WHERE id=${id} AND (user_id=${userId} OR ${userId}='admin')`;
        if (!camp) return res.status(404).json({error:"Not found"});

        // pending=true → return only PENDING leads (used by campaignRunner.resume)
        if (req.query.pending === "true") {
          const pendingLeads = await sql`
            SELECT lead_id, lead_name, lead_email, lead_company
            FROM campaign_leads
            WHERE campaign_id=${id} AND status='PENDING'
            ORDER BY id ASC
          `;
          return res.json({ pending_leads: pendingLeads });
        }

        // all_lead_ids=true → return every lead_id already in this campaign (any status)
        // Used by "Requeue unsent leads" to figure out which leads were never queued
        if (req.query.all_lead_ids === "true") {
          const rows = await sql`SELECT lead_id FROM campaign_leads WHERE campaign_id=${id}`;
          return res.json({ lead_ids: rows.map(r => String(r.lead_id)) });
        }

        const leads = await sql`SELECT * FROM campaign_leads WHERE campaign_id=${id} ORDER BY CASE WHEN status='PENDING' THEN 1 ELSE 0 END, sent_at DESC`;
        // campaign_leads.opens / .clicks were never filled in (they are always 0), so "follow up the
        // non-openers" used to select EVERYONE. Fill them from the real tracking events of THIS campaign
        // (scanner/bot hits excluded).
        try {
          const ev = await sql`SELECT lead_id, COUNT(*) FILTER (WHERE event_type='open' AND is_bot IS NOT TRUE)::int AS opens, COUNT(*) FILTER (WHERE event_type='click' AND is_bot IS NOT TRUE)::int AS clicks
                               FROM tracking_events WHERE campaign_id = ${id} GROUP BY lead_id`;
          const em = new Map(ev.map(e => [String(e.lead_id), e]));
          for (const l of leads) { const e = em.get(String(l.lead_id)); l.opens = e ? e.opens : 0; l.clicks = e ? e.clicks : 0; }
        } catch (e) { console.warn('[CAMPAIGN] tracking overlay skipped:', e.message); }
        return res.json({
          ...camp,
          stats:           typeof camp.stats           === 'string' ? JSON.parse(camp.stats           ||"{}") : (camp.stats           || {}),
          brief:           typeof camp.brief           === 'string' ? JSON.parse(camp.brief           ||"{}") : (camp.brief           || {}),
          variants:        typeof camp.variants        === 'string' ? JSON.parse(camp.variants        ||"[]") : (camp.variants        || []),
          schedule_config: typeof camp.schedule_config === 'string' ? JSON.parse(camp.schedule_config ||"{}") : (camp.schedule_config || {}),
          leads,
        });
      }

      if (req.method === "GET") {
        const camps = userId === "admin"
          ? await sql`SELECT * FROM campaigns ORDER BY created_at DESC LIMIT 100`
          : await sql`SELECT * FROM campaigns WHERE user_id=${userId} ORDER BY created_at DESC LIMIT 100`;
        return res.json(camps.map(c=>({
          ...c,
          stats:           typeof c.stats           === 'string' ? JSON.parse(c.stats           ||"{}") : (c.stats           || {}),
          brief:           typeof c.brief           === 'string' ? JSON.parse(c.brief           ||"{}") : (c.brief           || {}),
          variants:        typeof c.variants        === 'string' ? JSON.parse(c.variants        ||"[]") : (c.variants        || []),
          schedule_config: typeof c.schedule_config === 'string' ? JSON.parse(c.schedule_config ||"{}") : (c.schedule_config || {}),
        })));
      }

      if (req.method === "DELETE" && id) {
        await sql`DELETE FROM campaign_leads WHERE campaign_id=${id}`;
        await sql`DELETE FROM campaigns WHERE id=${id} AND (user_id=${userId} OR ${userId}='admin')`;
        return res.json({ ok: true });
      }

      // PATCH — update a campaign (time, name, variants, config, status, stats)
      if (req.method === "PATCH" && id) {
        const { name, scheduled_at, schedule_config, variants, status: newStatus,
                total_sent, total_failed, total_skipped, update_lead, cancel_retries } = req.body;

        // cancel_retries: stop the automatic next-day retries of this campaign's failed emails
        if (cancel_retries) {
          const owns = await sql`SELECT 1 FROM campaigns WHERE id=${id} AND (user_id=${userId} OR ${userId}='admin')`;
          if (!owns.length) return res.status(404).json({ error: "Not found" });
          const done = await sql`UPDATE campaign_leads SET retry_at = NULL WHERE campaign_id=${id} AND retry_at IS NOT NULL RETURNING id`;
          return res.json({ ok: true, cancelled: done.length });
        }

        // update_lead: update a single campaign_lead row PENDING → final status
        // AND atomically increment the campaign's running totals.
        // Called by campaignRunner after each individual send so stats are live.
        if (update_lead) {
          const { leadId, status: ls, subject, body, sentAt, variantIndex, failureReason, retry, senderEmail } = update_lead;
          const finalStatus = ls || 'SENT';
          // Owner's rule (2026-11-06): a FAILED or BOUNCED address is never mailed again — so no
          // next-day retry is scheduled any more (the `retry` flag from older UI builds is ignored).
          const retryAt = null;

          // Update the individual lead row
          await sql`
            UPDATE campaign_leads
            SET status         = ${finalStatus},
                subject        = ${subject   || ''},
                body           = ${body      || ''},
                sent_at        = ${sentAt    || Date.now()},
                variant_index  = ${variantIndex || 0},
                failure_reason = ${finalStatus === 'SENT' ? null : (failureReason ? String(failureReason).slice(0, 500) : null)},
                sender_email   = COALESCE(${senderEmail || null}, sender_email),
                attempts       = COALESCE(attempts, 0) + 1,
                retry_at       = ${retryAt}
            WHERE campaign_id = ${id}
              AND lead_id     = ${leadId}
              AND status      = 'PENDING'
          `;

          // The LEAD record follows: FAILED / BOUNCED becomes its status (never mailed again — see
          // _sendable.js). Done in the campaign owner's lead list; a note says why.
          if (finalStatus === 'FAILED' || finalStatus === 'BOUNCED') {
            try {
              const own = await sql`SELECT user_id FROM campaigns WHERE id = ${id}`;
              const ownerKey = ns("crm:leads", (own[0] && own[0].user_id) || userId);
              await leadstore.patchLeadById(ownerKey, leadId, l => l.status === 'UNSUBSCRIBED' ? l
                : { ...l, status: finalStatus, notes: (l.notes || '') + `\n[${new Date().toISOString()}] Email ${finalStatus === 'BOUNCED' ? 'bounced' : 'failed'}${failureReason ? ' — ' + String(failureReason).slice(0, 160) : ''}. Not sent again.` });
            } catch (e) { console.warn('[CRM] could not mark lead as ' + finalStatus + ':', e.message); }
          }

          // Atomically increment campaign-level counters so history shows live stats
          if (finalStatus === 'SENT') {
            await sql`UPDATE campaigns SET total_sent    = COALESCE(total_sent,0)    + 1 WHERE id = ${id}`.catch(()=>{});
          } else if (finalStatus === 'FAILED' || finalStatus === 'BOUNCED') {
            await sql`UPDATE campaigns SET total_failed  = COALESCE(total_failed,0)  + 1 WHERE id = ${id}`.catch(()=>{});
          } else if (finalStatus === 'SKIPPED') {
            await sql`UPDATE campaigns SET total_skipped = COALESCE(total_skipped,0) + 1 WHERE id = ${id}`.catch(()=>{});
          }

          return res.json({ ok: true });
        }

        await sql`
          UPDATE campaigns SET
            name            = COALESCE(${name          ?? null}, name),
            scheduled_at    = COALESCE(${scheduled_at  ?? null}, scheduled_at),
            schedule_config = COALESCE(${schedule_config ? JSON.stringify(schedule_config) : null}::jsonb, schedule_config),
            variants        = COALESCE(${variants        ? JSON.stringify(variants)        : null}::jsonb, variants),
            status          = COALESCE(${newStatus      ?? null}, status),
            total_sent      = COALESCE(${total_sent     ?? null}, total_sent),
            total_failed    = COALESCE(${total_failed   ?? null}, total_failed),
            total_skipped   = COALESCE(${total_skipped  ?? null}, total_skipped)
          WHERE id = ${id} AND (user_id = ${userId} OR ${userId} = 'admin')
        `;
        return res.json({ ok: true });
      }

      if (req.method === "POST") {
        const { id: providedId, name, target, sender, leads: campLeads, stats, brief, variants,
                status, scheduled_at, schedule_config, leads_only } = req.body;
        const campId = providedId || `camp_${Date.now()}`;

        // leads_only=true — insert/update leads in an existing campaign, don't touch campaign row
        if (leads_only && providedId && campLeads?.length) {
          // Parallel inserts (much faster than sequential for large PENDING pre-inserts)
          await Promise.all(campLeads.map(l =>
            sql`
              INSERT INTO campaign_leads (campaign_id,user_id,lead_id,lead_name,lead_email,lead_company,status,subject,body,sent_at,variant_index)
              VALUES (${campId},${userId},${l.id},${l.name||""},${l.email||""},${l.company||""},${l.status||"PENDING"},${l.subject||""},${l.body||""},${l.sentAt||null},${l.variantIndex||0})
            `.catch(()=>{})
          ));
          return res.json({ ok: true, id: campId });
        }

        const campStatus = status || 'COMPLETED';
        await sql`
          INSERT INTO campaigns (id,user_id,name,created_at,target,sender,total_sent,total_failed,total_skipped,stats,brief,variants,status,scheduled_at,schedule_config)
          VALUES (${campId},${userId},${name||"Campaign"},${Date.now()},${target||"all"},${sender||""},${stats?.sent||0},${stats?.failed||0},${stats?.skipped||0},${JSON.stringify(stats||{})},${JSON.stringify(brief||{})},${JSON.stringify(variants||[])},${campStatus},${scheduled_at||null},${JSON.stringify(schedule_config||{})})
          ON CONFLICT (id) DO UPDATE SET total_sent=EXCLUDED.total_sent, stats=EXCLUDED.stats, brief=EXCLUDED.brief, variants=EXCLUDED.variants, status=EXCLUDED.status, scheduled_at=EXCLUDED.scheduled_at, schedule_config=EXCLUDED.schedule_config
        `;
        if (req.body.is_test !== undefined) await sql`UPDATE campaigns SET is_test = ${!!req.body.is_test} WHERE id = ${campId}`.catch(()=>{});
        if (campLeads?.length) {
          for (const l of campLeads) {
            await sql`
              INSERT INTO campaign_leads (campaign_id,user_id,lead_id,lead_name,lead_email,lead_company,status,subject,body,sent_at,variant_index)
              VALUES (${campId},${userId},${l.id},${l.name||""},${l.email||""},${l.company||""},${l.status||"sent"},${l.subject||""},${l.body||""},${Date.now()},${l.variantIndex||0})
            `.catch(()=>{});
          }
        }
        return res.json({ok:true,id:campId});
      }
    } catch(err) {
      return res.status(500).json({error:err.message});
    }
  }

  // ── LEAD TRACKING SUMMARY (for pipeline table) ───────────────────────
  if (type === "lead-tracking" && req.method === "GET") {
    try {
      const sql = getSql();

      // Only return tracking for leads that belong to the calling user.
      const userLeads = await safeGet(ns("crm:leads", userId), []);
      const userLeadIds = userLeads.map(l => l.id).filter(Boolean);
      if (userLeadIds.length === 0) return res.json({});

      const campId = req.query.campId || null;

      let tracking, lastEmails;

      if (campId) {
        // ── Per-campaign mode ─────────────────────────────────────────────────
        // Opens/clicks come from tracking_events (has campaign_id per event).
        // Last email comes from campaign_leads for THIS campaign, so subject
        // and sent date always show even for leads that haven't opened yet.
        [tracking, lastEmails] = await Promise.all([
          sql`
            SELECT lead_id,
              COUNT(*) FILTER (WHERE event_type = 'open'  AND (is_bot IS NOT TRUE)) AS opens,
              COUNT(*) FILTER (WHERE event_type = 'click' AND (is_bot IS NOT TRUE)) AS clicks
            FROM tracking_events
            WHERE lead_id = ANY(${userLeadIds}) AND campaign_id = ${campId}
            GROUP BY lead_id
          `.catch(() => []),
          sql`
            SELECT DISTINCT ON (lead_id) lead_id, subject, body, sent_at, status
            FROM campaign_leads
            WHERE lead_id = ANY(${userLeadIds}) AND campaign_id = ${campId}
            ORDER BY lead_id, sent_at DESC
          `.catch(() => []),
        ]);
      } else {
        // ── Aggregate mode: cumulative opens/clicks across all campaigns ──────
        [tracking, lastEmails] = await Promise.all([
          sql`SELECT lead_id, opens, clicks FROM simple_tracking WHERE lead_id = ANY(${userLeadIds})`.catch(() => []),
          sql`SELECT DISTINCT ON (lead_id) lead_id, subject, body, sent_at, status FROM campaign_leads WHERE lead_id = ANY(${userLeadIds}) ORDER BY lead_id, sent_at DESC`.catch(() => []),
        ]);
      }

      const map = {};
      tracking.forEach(t => {
        map[t.lead_id] = { opens: parseInt(t.opens)||0, clicks: parseInt(t.clicks)||0 };
      });
      lastEmails.forEach(e => {
        map[e.lead_id] = { ...(map[e.lead_id]||{}), subject: e.subject, body: e.body, sentAt: e.sent_at, emailStatus: e.status };
      });
      return res.json(map);
    } catch(err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── MARK REPLIED (feedback loop) ─────────────────────────────────────
  if (type === "mark-replied" && req.method === "POST") {
    try {
      const { leadId } = req.body;
      if (!leadId) return res.status(400).json({ error: "Missing leadId" });
      const sql = getSql();
      await sql`UPDATE campaign_leads SET status='replied' WHERE lead_id=${leadId} AND status='sent'`;
      return res.json({ ok: true });
    } catch(err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── LEAD NOTES (activity timeline per lead) ───────────────────────────
  if (type === "notes") {
    try {
      const sql = getSql();
      await sql`CREATE TABLE IF NOT EXISTS lead_notes (
        id SERIAL PRIMARY KEY,
        lead_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        content TEXT NOT NULL,
        note_type TEXT DEFAULT 'note',
        created_at BIGINT NOT NULL
      )`.catch(()=>{});
      await sql`CREATE INDEX IF NOT EXISTS idx_lead_notes_lead ON lead_notes(lead_id, created_at DESC)`.catch(()=>{});

      const leadId = req.query.leadId || req.body?.leadId;

      if (req.method === "GET") {
        if (!leadId) return res.status(400).json({ error: "Missing leadId" });
        const notes = await sql`SELECT * FROM lead_notes WHERE lead_id=${leadId} ORDER BY created_at DESC LIMIT 100`;
        return res.json(notes);
      }
      if (req.method === "POST") {
        const { content, note_type = 'note' } = req.body;
        if (!leadId || !content) return res.status(400).json({ error: "Missing leadId or content" });
        const [note] = await sql`INSERT INTO lead_notes (lead_id, user_id, content, note_type, created_at) VALUES (${leadId}, ${userId}, ${content}, ${note_type}, ${Date.now()}) RETURNING *`;
        return res.json({ ok: true, note });
      }
      if (req.method === "DELETE") {
        const noteId = req.query.noteId;
        if (!noteId) return res.status(400).json({ error: "Missing noteId" });
        await sql`DELETE FROM lead_notes WHERE id=${noteId} AND (user_id=${userId} OR ${userId}='admin')`;
        return res.json({ ok: true });
      }
    } catch(err) { return res.status(500).json({ error: err.message }); }
  }

  // ── CSV EXPORT ────────────────────────────────────────────────────────
  if (type === "csv-export" && req.method === "GET") {
    try {
      const leads = await safeGet(ns("crm:leads", userId), []);
      const stageF  = req.query.stage  || '';
      const statusF = req.query.status || '';
      const groupF  = req.query.group  || '';
      const filtered = leads.filter(l =>
        (!stageF  || l.pipelineStage === stageF)  &&
        (!statusF || l.status        === statusF) &&
        (!groupF  || l.group         === groupF)
      );
      const headers = ['name','email','company','phone','role','pipelineStage','status','priority','group','tags','notes','createdAt'];
      const rows = filtered.map(l => headers.map(h => {
        const v = l[h] ?? '';
        return `"${String(v).replace(/"/g,'""')}"`;
      }).join(','));
      const csv = [headers.join(','), ...rows].join('\r\n');
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="leads-export-${Date.now()}.csv"`);
      return res.send(csv);
    } catch(err) { return res.status(500).json({ error: err.message }); }
  }

  // ── INVOICES ──────────────────────────────────────────────────────────
  if (type === "invoices") {
    try {
      const sql = getSql();
      await sql`CREATE TABLE IF NOT EXISTS invoices (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        client_id TEXT,
        client_name TEXT,
        client_email TEXT,
        number TEXT,
        items JSONB DEFAULT '[]',
        subtotal NUMERIC DEFAULT 0,
        tax NUMERIC DEFAULT 0,
        total NUMERIC DEFAULT 0,
        status TEXT DEFAULT 'DRAFT',
        due_date TEXT,
        notes TEXT,
        created_at BIGINT NOT NULL
      )`.catch(()=>{});

      if (req.method === "GET" && id) {
        const [inv] = await sql`SELECT * FROM invoices WHERE id=${id} AND (user_id=${userId} OR ${userId}='admin')`;
        if (!inv) return res.status(404).json({ error: "Not found" });
        return res.json({ ...inv, items: typeof inv.items === 'string' ? JSON.parse(inv.items||'[]') : inv.items });
      }
      if (req.method === "GET") {
        const rows = userId === 'admin'
          ? await sql`SELECT * FROM invoices ORDER BY created_at DESC`
          : await sql`SELECT * FROM invoices WHERE user_id=${userId} ORDER BY created_at DESC`;
        return res.json(rows.map(r => ({ ...r, items: typeof r.items === 'string' ? JSON.parse(r.items||'[]') : r.items })));
      }
      if (req.method === "POST") {
        const { client_id, client_name, client_email, items=[], subtotal=0, tax=0, total=0, due_date, notes='', status='DRAFT' } = req.body;
        const invId = `inv_${Date.now()}`;
        // Auto-increment invoice number
        const [last] = await sql`SELECT number FROM invoices WHERE user_id=${userId} ORDER BY created_at DESC LIMIT 1`.catch(()=>[]);
        const lastNum = parseInt((last?.number||'INV-000').replace(/\D/g,'')) || 0;
        const number = `INV-${String(lastNum + 1).padStart(3,'0')}`;
        const [inv] = await sql`INSERT INTO invoices (id,user_id,client_id,client_name,client_email,number,items,subtotal,tax,total,status,due_date,notes,created_at)
          VALUES (${invId},${userId},${client_id||null},${client_name||''},${client_email||''},${number},${JSON.stringify(items)},${subtotal},${tax},${total},${status},${due_date||null},${notes},${Date.now()}) RETURNING *`;
        return res.json({ ok: true, invoice: { ...inv, items } });
      }
      if (req.method === "PUT" && id) {
        const { client_name, client_email, items, subtotal, tax, total, due_date, notes, status } = req.body;
        await sql`UPDATE invoices SET
          client_name  = COALESCE(${client_name  ?? null}, client_name),
          client_email = COALESCE(${client_email ?? null}, client_email),
          items        = COALESCE(${items        ? JSON.stringify(items) : null}::jsonb, items),
          subtotal     = COALESCE(${subtotal     ?? null}, subtotal),
          tax          = COALESCE(${tax          ?? null}, tax),
          total        = COALESCE(${total        ?? null}, total),
          due_date     = COALESCE(${due_date     ?? null}, due_date),
          notes        = COALESCE(${notes        ?? null}, notes),
          status       = COALESCE(${status       ?? null}, status)
          WHERE id=${id} AND (user_id=${userId} OR ${userId}='admin')`;
        return res.json({ ok: true });
      }
      if (req.method === "DELETE" && id) {
        await sql`DELETE FROM invoices WHERE id=${id} AND (user_id=${userId} OR ${userId}='admin')`;
        return res.json({ ok: true });
      }
    } catch(err) { return res.status(500).json({ error: err.message }); }
  }

  // ── REVENUE STATS (pipeline + invoices) ──────────────────────────────
  if (type === "revenue" && req.method === "GET") {
    try {
      const sql = getSql();
      const [clients, deals] = await Promise.all([
        safeGet(ns("crm:clients", userId), []),
        safeGet(ns("crm:deals",   userId), []),
      ]);
      // Invoice revenue
      const invRows = await sql`SELECT status, SUM(total) as total FROM invoices WHERE user_id=${userId} OR ${userId}='admin' GROUP BY status`.catch(()=>[]);
      const invByStatus = {};
      invRows.forEach(r => { invByStatus[r.status] = parseFloat(r.total)||0; });

      // Pipeline value by stage
      const stageValue = {};
      deals.forEach(d => {
        const stage = d.stage || d.status || 'OPEN';
        stageValue[stage] = (stageValue[stage]||0) + (parseFloat(d.value)||0);
      });

      // Clients revenue
      const clientRevenue = clients.reduce((s,c) => s + (parseFloat(c.amount)||0), 0);
      const overdueRevenue = clients.filter(c=>c.paymentStatus==='OVERDUE').reduce((s,c)=>s+(parseFloat(c.amount)||0),0);

      return res.json({
        clientRevenue,
        overdueRevenue,
        invoices: invByStatus,
        pipeline: stageValue,
        totalInvoiced: Object.values(invByStatus).reduce((a,b)=>a+b,0),
        totalPaid: invByStatus['PAID']||0,
        totalPending: (invByStatus['SENT']||0) + (invByStatus['DRAFT']||0),
      });
    } catch(err) { return res.status(500).json({ error: err.message }); }
  }

  // ── DRIP SEQUENCES ────────────────────────────────────────────────────
  if (type === "drip-sequences") {
    try {
      const sql = getSql();
      await sql`CREATE TABLE IF NOT EXISTS drip_sequences (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
        steps JSONB DEFAULT '[]', active BOOLEAN DEFAULT TRUE, created_at BIGINT NOT NULL
      )`.catch(()=>{});
      await sql`CREATE TABLE IF NOT EXISTS drip_enrollments (
        id SERIAL PRIMARY KEY, sequence_id TEXT NOT NULL, lead_id TEXT NOT NULL,
        lead_email TEXT, lead_name TEXT, user_id TEXT NOT NULL,
        step_index INT DEFAULT 0, next_send_at BIGINT, status TEXT DEFAULT 'active',
        created_at BIGINT NOT NULL,
        UNIQUE(sequence_id, lead_id)
      )`.catch(()=>{});

      if (req.method === "GET" && id) {
        const [seq] = await sql`SELECT * FROM drip_sequences WHERE id=${id} AND (user_id=${userId} OR ${userId}='admin')`.catch(()=>[]);
        if (!seq) return res.status(404).json({ error:"Not found" });
        const enrollments = await sql`SELECT * FROM drip_enrollments WHERE sequence_id=${id} ORDER BY created_at DESC`.catch(()=>[]);
        return res.json({ ...seq, steps: typeof seq.steps==='string'?JSON.parse(seq.steps||'[]'):seq.steps, enrollments });
      }
      if (req.method === "GET") {
        const rows = userId==='admin'
          ? await sql`SELECT * FROM drip_sequences ORDER BY created_at DESC`
          : await sql`SELECT * FROM drip_sequences WHERE user_id=${userId} ORDER BY created_at DESC`;
        return res.json(rows.map(r=>({ ...r, steps: typeof r.steps==='string'?JSON.parse(r.steps||'[]'):r.steps })));
      }
      if (req.method === "POST" && !id) {
        const { name, steps=[] } = req.body;
        if (!name) return res.status(400).json({ error: "Name required" });
        const seqId = `drip_${Date.now()}`;
        const [seq] = await sql`INSERT INTO drip_sequences (id,user_id,name,steps,created_at) VALUES (${seqId},${userId},${name},${JSON.stringify(steps)},${Date.now()}) RETURNING *`;
        return res.json({ ok:true, sequence: { ...seq, steps } });
      }
      if (req.method === "PUT" && id) {
        const { name, steps, active } = req.body;
        await sql`UPDATE drip_sequences SET
          name   = COALESCE(${name   ?? null}, name),
          steps  = COALESCE(${steps  ? JSON.stringify(steps) : null}::jsonb, steps),
          active = COALESCE(${active ?? null}, active)
          WHERE id=${id} AND (user_id=${userId} OR ${userId}='admin')`;
        return res.json({ ok:true });
      }
      if (req.method === "DELETE" && id) {
        await sql`DELETE FROM drip_enrollments WHERE sequence_id=${id}`;
        await sql`DELETE FROM drip_sequences WHERE id=${id} AND (user_id=${userId} OR ${userId}='admin')`;
        return res.json({ ok:true });
      }
    } catch(err) { return res.status(500).json({ error: err.message }); }
  }

  // ── DRIP ENROLL ───────────────────────────────────────────────────────
  if (type === "drip-enroll" && req.method === "POST") {
    try {
      const sql = getSql();
      const { sequenceId, leads: enrollLeads = [] } = req.body;
      if (!sequenceId || !enrollLeads.length) return res.status(400).json({ error: "Missing sequenceId or leads" });
      const [seq] = await sql`SELECT * FROM drip_sequences WHERE id=${sequenceId}`.catch(()=>[]);
      if (!seq) return res.status(404).json({ error: "Sequence not found" });
      const steps = typeof seq.steps==='string' ? JSON.parse(seq.steps||'[]') : seq.steps;
      const firstDelay = steps[0]?.delayDays || 0;
      const nextSendAt = Date.now() + firstDelay * 86400000;
      let enrolled = 0;
      for (const l of enrollLeads) {
        await sql`INSERT INTO drip_enrollments (sequence_id,lead_id,lead_email,lead_name,user_id,step_index,next_send_at,created_at)
          VALUES (${sequenceId},${l.id},${l.email||''},${l.name||''},${userId},0,${nextSendAt},${Date.now()})
          ON CONFLICT (sequence_id,lead_id) DO NOTHING`.catch(()=>{});
        enrolled++;
      }
      return res.json({ ok:true, enrolled });
    } catch(err) { return res.status(500).json({ error: err.message }); }
  }

  // ── PURGE BOT OPENS — remove historical fake opens from known bot IPs ────────
  // Deletes tracking_events with is_bot=true AND recalculates simple_tracking counts.
  // Also deletes events from known bot IP ranges that slipped through before the fix.
  if (type === "purge-bot-opens" && req.method === "POST") {
    try {
      const sql = getSql();
      // Known bot IP prefixes that should never have been counted
      const botPrefixes = ['17.', '40.94.', '40.107.', '52.100.', '66.249.', '66.102.',
                           '104.47.', '172.253.', '130.211.', '35.190.', '23.21.', '54.240.'];
      const botIpConditions = botPrefixes.map(p => `ip LIKE '${p}%'`).join(' OR ');

      // 1. Mark any untagged bot events as is_bot=true
      const markedRes = await sql.unsafe(
        `UPDATE tracking_events SET is_bot = true WHERE event_type='open' AND is_bot IS DISTINCT FROM true AND (${botIpConditions})`
      );
      const marked = markedRes?.count || markedRes?.rowCount || 0;

      // 2. Recalculate simple_tracking opens for all affected leads
      // Get distinct lead_ids that had bot opens counted in simple_tracking
      const affected = await sql.unsafe(
        `SELECT DISTINCT lead_id FROM tracking_events WHERE event_type='open' AND (is_bot=true OR (${botIpConditions}))`
      );
      let recalculated = 0;
      for (const row of (affected || [])) {
        const lid = row.lead_id;
        // Count only real opens for this lead
        const realOpens = await sql`
          SELECT COUNT(*) as cnt FROM tracking_events
          WHERE lead_id=${lid} AND event_type='open' AND (is_bot IS NULL OR is_bot=false)
        `;
        const realCount = parseInt(realOpens[0]?.cnt || 0);
        const lastOpenRow = await sql`
          SELECT created_at FROM tracking_events
          WHERE lead_id=${lid} AND event_type='open' AND (is_bot IS NULL OR is_bot=false)
          ORDER BY created_at DESC LIMIT 1
        `;
        const lastOpen = lastOpenRow[0]?.created_at || null;
        if (realCount === 0) {
          await sql`DELETE FROM simple_tracking WHERE lead_id=${lid}`.catch(()=>{});
        } else {
          await sql`
            INSERT INTO simple_tracking (lead_id, opens, last_open) VALUES (${lid}, ${realCount}, ${lastOpen})
            ON CONFLICT (lead_id) DO UPDATE SET opens=${realCount}, last_open=${lastOpen}
          `.catch(()=>{});
        }
        recalculated++;
      }
      console.log(`🧹 [PURGE-BOT] Marked ${marked} bot events, recalculated ${recalculated} leads`);
      return res.json({ ok: true, marked, recalculated, affectedLeads: recalculated });
    } catch(err) {
      console.error('[PURGE-BOT] Error:', err.message);
      return res.status(500).json({ error: err.message });
    }
  }

  res.status(400).json({ error: "Invalid type parameter" });
};
