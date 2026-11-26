// api/_leadstore.js — the ONE safe way to change a lead list (shared module, not a route).
//
// A user's leads are one JSON array in kv_store (crm:leads / crm:leads:<userId>). Until now every
// writer did "read the whole list → change it → write the whole list" with nothing in between, so
// whoever wrote last silently erased what the others had done: a browser tab that loaded before an
// import saved its old copy over the import; an open/click stage update did the same from the server.
//
// Now:
//   · every write happens inside a transaction that LOCKS the list row (SELECT … FOR UPDATE), so two
//     writers can never interleave;
//   · the list has a revision counter (kv "<key>#rev") and every lead carries `_rev` (the revision at
//     which it last changed) and `_by` (who changed it: a browser tab's clientId, or "server");
//   · a browser save is MERGED, lead by lead, instead of replacing the list (mergeClientSave):
//       – a lead the tab never saw (added/changed after the tab loaded) is kept, never deleted;
//       – a lead that changed elsewhere after the tab loaded it keeps the newer version;
//       – everything else the tab sends is accepted.
//   · server-side changes go through mutate()/patchLeadById().
//
// `_rev` / `_by` / `_at` (when it last changed, ms) are bookkeeping; they are ignored when two versions
// of a lead are compared.

const { getSql } = require("./_db");
const { ensureTable } = require("./_redis");   // creates kv_store on a brand-new database

const META = new Set(["_rev", "_by", "_at"]);
const revKey = key => `rev:${key}`;
const tombKey = key => `tomb:${key}`;        // ids deleted from this list (so an old tab cannot bring them back)
const TOMB_MAX = 20000;          // not "crm:leads…", so LIKE 'crm:leads%' scans never see it
const keyFor = userId => (!userId || userId === "admin" ? "crm:leads" : `crm:leads:${userId}`);
const ownerOf = key => (key === "crm:leads" ? "admin" : key.slice("crm:leads:".length));

// Order-independent fingerprint of a lead without the bookkeeping fields.
function fingerprint(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return "[" + v.map(fingerprint).join(",") + "]";
  return "{" + Object.keys(v).filter(k => !META.has(k) && v[k] !== undefined).sort().map(k => JSON.stringify(k) + ":" + fingerprint(v[k])).join(",") + "}";
}
const same = (a, b) => fingerprint(a) === fingerprint(b);

// Run fn(tx, leads, rev) with the list row locked. fn returns { leads, ... } to write, or a result
// without `leads` to leave the list alone. Whatever fn returns is passed back with the (new) rev.
async function locked(key, fn) {
  await ensureTable();
  const sql = getSql();
  return sql.begin(async tx => {
    await tx`INSERT INTO kv_store (key, value) VALUES (${key}, '[]') ON CONFLICT (key) DO NOTHING`;
    const row = await tx`SELECT value FROM kv_store WHERE key = ${key} FOR UPDATE`;
    let leads;
    try { leads = JSON.parse(row[0].value || "[]"); }
    catch { throw new Error(`lead list ${key} is not valid JSON — refusing to overwrite it`); }
    if (!Array.isArray(leads)) throw new Error(`lead list ${key} is not a list — refusing to overwrite it`);
    const r = await tx`SELECT value FROM kv_store WHERE key = ${revKey(key)}`;
    const rev = r.length ? (parseInt(r[0].value) || 0) : 0;
    const out = await fn(tx, leads, rev);
    if (!out || !out.leads) return { ...(out || {}), leads: undefined, rev, written: false };
    const newRev = rev + 1;
    await tx`UPDATE kv_store SET value = ${JSON.stringify(out.leads)}, expires_at = NULL WHERE key = ${key}`;
    await tx`INSERT INTO kv_store (key, value) VALUES (${revKey(key)}, ${String(newRev)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    return { ...out, rev: newRev, written: true };
  });
}

async function getRev(key) {
  await ensureTable();
  const r = await getSql()`SELECT value FROM kv_store WHERE key = ${revKey(key)}`;
  return r.length ? (parseInt(r[0].value) || 0) : 0;
}

// Server-side change. fn(leads) returns a new array (or null/undefined for "no change"). Leads whose
// content changed get the new revision and _by:"server"; untouched leads keep theirs.
async function mutate(key, fn) {
  return locked(key, async (tx, leads, rev) => {
    const next = await fn(leads);
    if (!Array.isArray(next)) return null;
    const before = new Map(leads.filter(l => l && l.id != null).map(l => [l.id, l]));
    let changed = 0;
    const stamped = next.map(l => {
      if (!l || l.id == null) return l;
      const old = before.get(l.id);
      if (old && same(old, l)) return old;
      changed++;
      return { ...l, _rev: rev + 1, _by: "server", _at: Date.now() };
    });
    if (!changed && stamped.length === leads.length) return null;
    return { leads: stamped, changed };
  });
}

// Change ONE lead by id. fn(lead) → new lead (or the same object / null for "no change").
async function patchLeadById(key, leadId, fn) {
  let hit = false;
  const r = await mutate(key, leads => {
    let touched = false;
    const out = leads.map(l => {
      if (!l || l.id !== leadId) return l;
      hit = true;
      const n = fn(l);
      if (!n || n === l) return l;
      touched = true; return n;
    });
    return touched ? out : null;
  });
  return { ...r, found: hit };
}

// Apply fn to every user's lead list (opt-out and friends). fn(leads, key) → new array or null.
async function mutateAll(fn) {
  const keys = (await getSql()`SELECT key FROM kv_store WHERE key LIKE 'crm:leads%' AND left(ltrim(value), 1) = '['`).map(r => r.key);
  let stores = 0;
  for (const key of keys) { const r = await mutate(key, leads => fn(leads, key)); if (r.written) stores++; }
  return stores;
}

// Read-only snapshot of every list: [{ key, userId, leads }]
async function readAll() {
  const rows = await getSql()`SELECT key, value FROM kv_store WHERE key LIKE 'crm:leads%'`;
  const out = [];
  for (const r of rows) {
    let a; try { a = JSON.parse(r.value); } catch { continue; }
    if (Array.isArray(a)) out.push({ key: r.key, userId: ownerOf(r.key), leads: a });
  }
  return out;
}

// Merge a browser tab's full lead list into the stored one.
//   incoming  the tab's list            baseRev   the list revision the tab last LOADED (0 if unknown)
//   clientId  the tab's id              prepare   optional (lead, stored|null) → lead, applied before comparing
// Returns { rev, written, added, updated, removed, keptNewer, keptUnseen, droppedDeleted }
async function mergeClientSave(key, incoming, baseRev, clientId, prepare) {
  if (!Array.isArray(incoming)) throw new Error("leads must be a list");
  const base = Number.isFinite(Number(baseRev)) ? Number(baseRev) : 0;
  const by = String(clientId || "legacy").slice(0, 64);
  return locked(key, async (tx, stored, rev) => {
    const newRev = rev + 1;
    const tr = await tx`SELECT value FROM kv_store WHERE key = ${tombKey(key)}`;
    let tomb = {}; try { tomb = tr.length ? (JSON.parse(tr[0].value) || {}) : {}; } catch { tomb = {}; }
    let tombDirty = false;
    const S = new Map(stored.filter(l => l && l.id != null).map(l => [l.id, l]));
    const seen = new Set();
    const st = { added: 0, updated: 0, removed: 0, keptNewer: 0, keptUnseen: 0, droppedDeleted: 0 };
    const out = [];
    for (const L of incoming) {
      if (!L || L.id == null || seen.has(L.id)) continue;
      seen.add(L.id);
      const cur = S.get(L.id);
      if (!cur) {
        // not on the server: it was deleted elsewhere (it carries a _rev, or its id is in the deleted
        // list) → stays deleted; otherwise it is brand new → add
        if (L._rev || tomb[L.id] !== undefined) { st.droppedDeleted++; continue; }
        const n = prepare ? prepare(L, null) : L;
        out.push({ ...n, _rev: newRev, _by: by, _at: Date.now() }); st.added++; continue;
      }
      const curRev = cur._rev || 0, tabRev = L._rev || 0;
      const candidate = prepare ? prepare(L, cur) : L;
      if (same(cur, candidate)) { out.push(cur); continue; }
      // changed after this tab loaded it, by someone else → the newer stored version wins
      if (curRev > tabRev && cur._by !== by) { out.push(cur); st.keptNewer++; continue; }
      out.push({ ...candidate, _rev: newRev, _by: by, _at: Date.now() }); st.updated++;
    }
    for (const cur of stored) {
      if (!cur || cur.id == null) continue;
      if (seen.has(cur.id)) continue;
      // missing from the tab's list: created/changed after the tab loaded → the tab never saw it → keep
      if ((cur._rev || 0) > base) { out.push(cur); st.keptUnseen++; }
      else { st.removed++; tomb[cur.id] = newRev; tombDirty = true; }
    }
    if (tombDirty) {
      const ids = Object.keys(tomb);
      if (ids.length > TOMB_MAX) for (const id of ids.sort((a, b) => tomb[a] - tomb[b]).slice(0, ids.length - TOMB_MAX)) delete tomb[id];
      await tx`INSERT INTO kv_store (key, value) VALUES (${tombKey(key)}, ${JSON.stringify(tomb)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    }
    if (!st.added && !st.updated && !st.removed) return st;
    return { ...st, leads: out };
  });
}

module.exports = { keyFor, ownerOf, revKey, fingerprint, same, getRev, mutate, patchLeadById, mutateAll, readAll, mergeClientSave };
