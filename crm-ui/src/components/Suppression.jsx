// Do-not-mail flags: one badge per reason (opt-out / bounce / failed send / closure hold / active
// conversation). The server writes them on every lead as `suppression: [...]` (api/_suppression.js).
// A lead that says VALID and sits in a normal group is still NOT safe to mail when it carries a flag.
import { useState, useEffect } from 'react'
import { SUPPRESSION_META, sendBlockReason } from '../utils'
import { toast } from './ui'

export const authHeader = () => ({ Authorization: `Bearer ${localStorage.getItem('crm_token') || ''}` })
export const vaQuery = (viewAs, first = false) => viewAs ? `${first ? '?' : '&'}viewAs=${encodeURIComponent(viewAs)}` : ''

export function SuppressionBadges({ lead, className = '' }) {
  const flags = Array.isArray(lead?.suppression) ? lead.suppression : []
  if (!flags.length) return null
  return (
    <span className={`inline-flex flex-wrap gap-1 ${className}`}>
      {flags.map(f => {
        const m = SUPPRESSION_META[f] || { label: f, cls: 'bg-slate-200 text-slate-700', icon: '⛔' }
        return <span key={f} className={`badge text-[10px] font-bold ${m.cls}`} title={`${m.label} — this contact is never emailed`}>{m.icon} {m.label}</span>
      })}
    </span>
  )
}

// "Why is this lead not being mailed?" as one short badge (covers statuses and stages too).
export function BlockBadge({ lead }) {
  const r = sendBlockReason(lead)
  if (!r) return <span className="badge text-[10px] bg-emerald-50 text-emerald-700">✓ send-safe</span>
  return <span className="badge text-[10px] bg-red-50 text-red-700" title={r.label}>⛔ {r.label}</span>
}

// Download text as a file (CSV exports).
export function downloadText(name, text, type = 'text/csv;charset=utf-8') {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type }))
  a.download = name
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}

// One click → three CSV files: leads (stable ids, original batch, current group, status, stage,
// timestamps), the central unsubscribe list, and hold/exclusion records with reasons.
export async function exportEverything({ ids, viewAs } = {}) {
  const res = await fetch('/api/data?type=export' + vaQuery(viewAs), {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeader() },
    body: JSON.stringify(ids && ids.length ? { ids } : {}),
  })
  const d = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`)
  d.files.forEach((f, i) => setTimeout(() => downloadText(f.name, f.csv), i * 400))   // browsers block simultaneous downloads
  return d.counts
}

// Sender allowance (server-enforced daily cap): [{ sender, cap, used, remaining, resetAt }]
export function useAllowance(viewAs, deps = []) {
  const [state, setState] = useState({ loading: true, senders: [], error: '' })
  useEffect(() => {
    let dead = false
    setState(s => ({ ...s, loading: true }))
    fetch('/api/data?type=allowance' + vaQuery(viewAs), { headers: authHeader() })
      .then(async r => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`); return d })
      .then(d => { if (!dead) setState({ loading: false, senders: d.senders || [], error: '' }) })
      .catch(e => { if (!dead) setState({ loading: false, senders: [], error: e.message }) })
    return () => { dead = true }
  }, [viewAs, ...deps]) // eslint-disable-line
  return state
}

// Put contacts on hold / release (closure | conversation).
export async function setHold({ leadIds, emails, holdType, reason, viewAs }) {
  const res = await fetch('/api/data?type=holds' + vaQuery(viewAs), { method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeader() }, body: JSON.stringify({ leadIds, emails, holdType, reason }) })
  const d = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`)
  return d
}
export async function releaseHold({ email, holdType, viewAs }) {
  const res = await fetch('/api/data?type=holds' + vaQuery(viewAs), { method: 'DELETE', headers: { 'Content-Type': 'application/json', ...authHeader() }, body: JSON.stringify({ email, holdType }) })
  const d = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`)
  return d
}

// Saved views (per user, stored on the server): { id, name, page, state }
export function useSavedViews(page) {
  const [views, setViews] = useState([])
  useEffect(() => {
    fetch('/api/data?type=views', { headers: authHeader() }).then(r => r.ok ? r.json() : { views: [] }).then(d => setViews((d.views || []).filter(v => v.page === page))).catch(() => {})
  }, [page])
  async function save(name, state) {
    const r = await fetch('/api/data?type=views', { method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeader() }, body: JSON.stringify({ name, page, state }) })
    const d = await r.json().catch(() => ({}))
    if (!r.ok) { toast('Could not save the view: ' + (d.error || r.status), 'error'); return }
    setViews((d.views || []).filter(v => v.page === page)); toast(`View "${name}" saved`, 'success')
  }
  async function remove(id) {
    const r = await fetch('/api/data?type=views', { method: 'DELETE', headers: { 'Content-Type': 'application/json', ...authHeader() }, body: JSON.stringify({ id }) })
    const d = await r.json().catch(() => ({}))
    if (r.ok) setViews((d.views || []).filter(v => v.page === page))
  }
  return { views, save, remove }
}

// Small "Views" control: pick a saved view, save the current one, delete.
export function SavedViews({ page, current, onApply }) {
  const { views, save, remove } = useSavedViews(page)
  const [sel, setSel] = useState('')
  return (
    <span className="inline-flex items-center gap-1">
      <select className="input w-40 text-xs" value={sel} onChange={e => { setSel(e.target.value); const v = views.find(x => x.id === e.target.value); if (v) onApply(v.state) }} title="Saved views">
        <option value="">★ Saved views{views.length ? ` (${views.length})` : ''}</option>
        {views.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
      </select>
      <button className="text-xs px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50" title="Save the current search / filters as a view"
        onClick={() => { const n = prompt('Name for this view:'); if (n && n.trim()) save(n.trim(), current) }}>Save view</button>
      {sel && <button className="text-xs px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-red-500 hover:bg-red-50" title="Delete this saved view"
        onClick={() => { if (confirm('Delete this saved view?')) { remove(sel); setSel('') } }}>✕</button>}
    </span>
  )
}
