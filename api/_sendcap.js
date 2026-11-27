// api/_sendcap.js — the daily sending cap, enforced by the SERVER (shared module, not a route).
//
// Before this the cap lived only in the browser's campaign runner: a second tab, a resumed run or a
// retry job each counted on their own, and on 11 Nov a 500/day sender sent 522. Now every send —
// campaign, scheduled run, drip, retry, single email — must take a slot here first, inside
// /api/send-email and /api/send-smtp, so no caller can go past the cap.
//
// How: table send_slots (one row per send attempt). reserve() runs in a transaction holding a
// per-sender advisory lock, counts that sender's rows in the last 24 hours — INCLUDING sends still in
// flight — and inserts a row only if the count is below the cap. release() removes the row when the
// provider definitely did not accept the message; if the outcome is unknown the slot stays used.
//
// The cap is the sender profile's "Max emails per day" (dailyCap) as stored on the server — the number
// a browser sends is never trusted. Default: 500 for Gmail, 50 for SMTP. Window: rolling 24 hours.

const { getSql } = require("./_db");

const WINDOW_MS = 24 * 60 * 60 * 1000;
const norm = e => String(e || "").trim().toLowerCase();
const defaultCap = type => (type === "smtp" ? 50 : 500);

let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    const sql = getSql();
    await sql`CREATE TABLE IF NOT EXISTS send_slots (
      id          BIGSERIAL PRIMARY KEY,
      sender_lc   TEXT NOT NULL,
      at          BIGINT NOT NULL,
      lead_id     TEXT,
      campaign_id TEXT,
      state       TEXT NOT NULL DEFAULT 'reserved'
    )`;
    await sql`CREATE INDEX IF NOT EXISTS idx_send_slots_sender_at ON send_slots(sender_lc, at)`.catch(() => {});
    // First run: count what was already sent in the last 24 h (from the campaign history), so the cap
    // is right from the first minute instead of starting at zero.
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM send_slots`;
    if (n === 0) {
      const since = Date.now() - WINDOW_MS;
      await sql`
        INSERT INTO send_slots (sender_lc, at, lead_id, campaign_id, state)
        SELECT lower(trim(sender_email)), sent_at, lead_id, campaign_id, 'sent'
        FROM campaign_leads
        WHERE status IN ('SENT', 'REPLIED') AND sent_at >= ${since} AND coalesce(trim(sender_email), '') <> ''`.catch(e => console.warn("[CAP] backfill skipped:", e.message));
    }
  })().catch(e => { ready = null; throw e; });
  return ready;
}

// The cap for a sender, from the profiles stored on the server (cached for a minute).
let capCache = { at: 0, map: new Map() };
async function capFor(sender, typeHint) {
  const lc = norm(sender);
  if (Date.now() - capCache.at > 60000) {
    const map = new Map();
    const rows = await getSql()`SELECT value FROM kv_store WHERE key LIKE 'crm:profiles%'`;
    for (const r of rows) {
      let arr; try { arr = JSON.parse(r.value); } catch { continue; }
      if (!Array.isArray(arr)) continue;
      for (const p of arr) {
        if (!p) continue;
        const cap = parseInt(p.dailyCap) > 0 ? parseInt(p.dailyCap) : defaultCap(p.type);
        for (const id of [p.user, p.email, p.alias]) {
          const k = norm(id); if (!k) continue;
          // the same mailbox in two users' lists: the LOWER cap wins
          map.set(k, map.has(k) ? Math.min(map.get(k), cap) : cap);
        }
      }
    }
    capCache = { at: Date.now(), map };
  }
  return capCache.map.has(lc) ? capCache.map.get(lc) : defaultCap(typeHint);
}
function forgetCaps() { capCache.at = 0; }

// Take one slot. → { ok:true, id, used, cap } or { ok:false, used, cap, resetAt }
async function reserve({ sender, type, leadId, campaignId }) {
  const lc = norm(sender);
  if (!lc) return { ok: true, id: null, used: 0, cap: Infinity };       // no identifiable sender → nothing to count against
  await ensure();
  const cap = await capFor(lc, type);
  const now = Date.now(), since = now - WINDOW_MS;
  return getSql().begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"sendcap:" + lc}))`;
    const [{ n, oldest }] = await tx`SELECT count(*)::int AS n, min(at) AS oldest FROM send_slots WHERE sender_lc = ${lc} AND at > ${since}`;
    if (n >= cap) return { ok: false, used: n, cap, resetAt: oldest ? Number(oldest) + WINDOW_MS : now + WINDOW_MS };
    const [row] = await tx`INSERT INTO send_slots (sender_lc, at, lead_id, campaign_id) VALUES (${lc}, ${now}, ${leadId || null}, ${campaignId || null}) RETURNING id`;
    return { ok: true, id: row.id, used: n + 1, cap };
  });
}

// The provider did not accept the message → give the slot back.
async function release(id) {
  if (!id) return;
  await getSql()`DELETE FROM send_slots WHERE id = ${id}`.catch(e => console.warn("[CAP] release failed:", e.message));
}
// The message went out (or may have) → the slot stays used.
async function confirm(id, state = "sent") {
  if (!id) return;
  await getSql()`UPDATE send_slots SET state = ${state} WHERE id = ${id}`.catch(() => {});
}

// For the pre-send preview: [{ sender, cap, used, remaining, resetAt }]
async function allowance(senders) {
  await ensure();
  const since = Date.now() - WINDOW_MS, out = [];
  for (const s of senders) {
    const lc = norm(s.sender || s); if (!lc) continue;
    const cap = await capFor(lc, s.type);
    const [{ n, oldest }] = await getSql()`SELECT count(*)::int AS n, min(at) AS oldest FROM send_slots WHERE sender_lc = ${lc} AND at > ${since}`;
    out.push({ sender: lc, cap, used: n, remaining: Math.max(0, cap - n), resetAt: n >= cap && oldest ? Number(oldest) + WINDOW_MS : null });
  }
  return out;
}

// Housekeeping: rows older than 3 days are of no use.
async function prune() {
  await ensure();
  await getSql()`DELETE FROM send_slots WHERE at < ${Date.now() - 3 * WINDOW_MS}`.catch(() => {});
}

module.exports = { reserve, release, confirm, allowance, capFor, forgetCaps, prune, ensure, WINDOW_MS };
