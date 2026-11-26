// api/_suppression.js — every reason an address must not be mailed, in one place (shared module).
//
// Four reasons, each with its own flag (the UI shows one badge per reason):
//   optout        the person opted out               → table opt_outs            (see _optout.js)
//   bounce        an email to them hard-bounced       → campaign_leads BOUNCED    (see _sendable.js)
//   failed        an email to them failed             → campaign_leads FAILED
//   closure       closure hold — the business is closed / do not pursue          → table lead_holds
//   conversation  active-conversation hold — someone is talking to them by hand   → table lead_holds
//
// "VALID + in a group" is NOT "safe to mail": a lead is send-safe only when it has no flag here (and
// passes isSendable). The flags are written onto each lead as `suppression: [...]` on CRM load and
// save, the send endpoints refuse flagged addresses, and the pre-send report lists every excluded
// recipient with its reason.

const { getSql } = require("./_db");
const { ensureOptOutTable } = require("./_optout");

const HOLD_TYPES = ["closure", "conversation"];
const LABEL = { optout: "Opted out", bounce: "Hard bounce", failed: "Send failed", closure: "Closure hold", conversation: "Active conversation" };
const ORDER = ["optout", "bounce", "failed", "closure", "conversation"];
const norm = e => String(e || "").trim().toLowerCase();

let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    const sql = getSql();
    await ensureOptOutTable();
    await sql`CREATE TABLE IF NOT EXISTS lead_holds (
      id         BIGSERIAL PRIMARY KEY,
      email_lc   TEXT NOT NULL,
      email      TEXT NOT NULL,
      type       TEXT NOT NULL,
      reason     TEXT,
      lead_id    TEXT,
      user_id    TEXT,
      name       TEXT,
      company    TEXT,
      created_by TEXT,
      created_at BIGINT NOT NULL,
      UNIQUE (email_lc, type)
    )`;
  })().catch(e => { ready = null; throw e; });
  return ready;
}

// Put an address on hold. Idempotent (a second call updates the reason).
async function addHold({ email, type, reason, leadId, userId, name, company, by }) {
  if (!HOLD_TYPES.includes(type)) throw new Error(`Unknown hold type "${type}" — use closure or conversation`);
  const em = String(email || "").trim(); const lc = norm(em);
  if (!lc) throw new Error("Missing email");
  await ensure();
  await getSql()`
    INSERT INTO lead_holds (email_lc, email, type, reason, lead_id, user_id, name, company, created_by, created_at)
    VALUES (${lc}, ${em}, ${type}, ${reason ? String(reason).slice(0, 500) : null}, ${leadId || null}, ${userId || null}, ${name || null}, ${company || null}, ${by || null}, ${Date.now()})
    ON CONFLICT (email_lc, type) DO UPDATE SET reason = COALESCE(EXCLUDED.reason, lead_holds.reason)`;
  return { email: em, type };
}

async function removeHold(email, type) {
  await ensure();
  const r = await getSql()`DELETE FROM lead_holds WHERE email_lc = ${norm(email)} AND type = ${type} RETURNING id`;
  return r.length;
}

// A hold on this address? → { type, reason } | null     (used by the send endpoints)
async function holdOn(email) {
  const lc = norm(email); if (!lc) return null;
  await ensure();
  const r = await getSql()`SELECT type, reason FROM lead_holds WHERE email_lc = ${lc} ORDER BY created_at LIMIT 1`;
  return r.length ? { type: r[0].type, reason: r[0].reason || "" } : null;
}

// email_lc → [{ type, reason, at, source }] for EVERY suppressed address, all four reasons.
async function suppressionMap() {
  await ensure();
  const sql = getSql();
  const m = new Map();
  const push = (lc, e) => { if (!lc) return; if (!m.has(lc)) m.set(lc, []); m.get(lc).push(e); };
  for (const r of await sql`SELECT email_lc, source, created_at FROM opt_outs`)
    push(r.email_lc, { type: "optout", reason: r.source || "", at: Number(r.created_at), source: r.source || "" });
  const failed = await sql`
    SELECT lower(trim(lead_email)) AS lc, bool_or(status = 'BOUNCED') AS bounced, max(sent_at) AS at,
           (array_agg(failure_reason ORDER BY sent_at DESC NULLS LAST))[1] AS reason
    FROM campaign_leads WHERE status IN ('FAILED', 'BOUNCED') AND coalesce(trim(lead_email), '') <> '' GROUP BY 1`.catch(() => []);
  for (const r of failed) push(r.lc, { type: r.bounced ? "bounce" : "failed", reason: r.reason || "", at: Number(r.at) || null, source: "campaign" });
  for (const r of await sql`SELECT email_lc, type, reason, created_at, created_by FROM lead_holds`)
    push(r.email_lc, { type: r.type, reason: r.reason || "", at: Number(r.created_at), source: r.created_by || "" });
  for (const list of m.values()) list.sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type));
  return m;
}

// Write the flags onto lead records: lead.suppression = ["optout","closure"] (absent when clean).
// Used on CRM load AND save, so the stored copy and every screen agree with the tables.
async function applySuppressionOverlay(leads, map) {
  if (!Array.isArray(leads) || !leads.length) return { leads, changed: 0 };
  const m = map || await suppressionMap();
  let changed = 0;
  const out = leads.map(l => {
    if (!l || typeof l !== "object") return l;
    const flags = (m.get(norm(l.email)) || []).map(x => x.type);
    const cur = Array.isArray(l.suppression) ? l.suppression : [];
    if (flags.length === cur.length && flags.every((f, i) => f === cur[i])) return l;
    changed++;
    if (!flags.length) { const { suppression, ...rest } = l; return rest; }
    return { ...l, suppression: flags };
  });
  return { leads: changed ? out : leads, changed };
}

// Rows for the Interests → On hold tab and for exports.
async function listHolds({ userId, isAdmin }) {
  await ensure();
  const sql = getSql();
  const rows = isAdmin
    ? await sql`SELECT * FROM lead_holds ORDER BY created_at DESC LIMIT 5000`
    : await sql`SELECT * FROM lead_holds WHERE user_id = ${userId} ORDER BY created_at DESC LIMIT 5000`;
  return rows.map(r => ({ id: r.lead_id || r.email_lc, email: r.email, name: r.name || "", company: r.company || "", type: r.type, reason: r.reason || "", createdAt: Number(r.created_at), createdBy: r.created_by || "" }));
}

module.exports = { HOLD_TYPES, LABEL, ORDER, ensure, addHold, removeHold, holdOn, suppressionMap, applySuppressionOverlay, listHolds, norm };
