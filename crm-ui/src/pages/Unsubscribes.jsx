import { useCRM } from '../store'
import { PageHeader, Empty, Btn, toast } from '../components/ui'
import { fmtDate, SUPPRESSION_META } from '../utils'
import { releaseHold, downloadText, vaQuery } from '../components/Suppression'
import { ThumbsUp, ThumbsDown, Download, RefreshCw, PauseCircle, AlertTriangle } from 'lucide-react'
import { useState, useEffect, useRef } from 'react'

// Interests — who said yes, who opted out, who is on hold.
//
// LOADING RULE: a list that has not arrived yet is `null`, never `[]`. While something is still
// loading the page keeps showing the LAST KNOWN numbers (with a "refreshing…" marker and the time of
// the last successful sync) — it never shows a provisional 0 or an empty table as if it were real.
const CACHE_KEY = 'crm_interests_cache_v1'
const readCache = (scope) => { try { const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); return c && c.scope === scope ? c : null } catch { return null } }

export default function Interests() {
  const { loadFromRedis, viewAs } = useCRM()
  const scope = (localStorage.getItem('crm_userId') || localStorage.getItem('crm_role') || 'me') + '|' + (viewAs || '')
  const cached = useRef(readCache(scope)).current
  const [tab, setTab]                     = useState('not-interested')
  const [interested, setInterested]       = useState(cached ? cached.interested : null)       // null = not known yet
  const [notInterested, setNotInterested] = useState(cached ? cached.notInterested : null)
  const [holds, setHolds]                 = useState(cached ? cached.holds : null)
  const [syncedAt, setSyncedAt]           = useState(cached ? cached.at : null)
  const [loading, setLoading]             = useState(true)
  const [errors, setErrors]               = useState({})      // { interested|notInterested|holds: message }
  const authHeader = () => ({ Authorization: `Bearer ${localStorage.getItem('crm_token') || ''}` })

  useEffect(() => { loadData() }, [viewAs]) // eslint-disable-line

  async function getList(url, pick) {
    const res = await fetch(url, { headers: authHeader() })
    if (!res.ok) throw new Error(`the server answered ${res.status}`)
    const data = await res.json()
    const list = pick(data)
    if (!Array.isArray(list)) throw new Error('unexpected answer from the server')
    return list
  }

  async function loadData() {
    setLoading(true)
    const errs = {}
    const [a, b, c] = await Promise.all([
      getList('/api/ops?type=interested-list' + vaQuery(viewAs), d => d.interested).catch(e => { errs.interested = e.message; return null }),
      getList('/api/ops?type=unsubscribed-list' + vaQuery(viewAs), d => d.unsubscribed).catch(e => { errs.notInterested = e.message; return null }),
      getList('/api/data?type=holds' + vaQuery(viewAs), d => d.holds).catch(e => { errs.holds = e.message; return null }),
    ])
    // A failed request keeps the previous list on screen — it never becomes "0".
    if (a) setInterested(a)
    if (b) setNotInterested(b)
    if (c) setHolds(c)
    setErrors(errs)
    if (a && b && c) {
      const at = Date.now()
      setSyncedAt(at)
      try { localStorage.setItem(CACHE_KEY, JSON.stringify({ scope, at, interested: a, notInterested: b, holds: c })) } catch { /* cache only */ }
    }
    setLoading(false)
  }

  async function resubscribe(lead) {
    if (!confirm('Re-subscribe this contact? They will be able to receive emails again.')) return
    try {
      const res = await fetch('/api/ops?type=resubscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader() },
        body: JSON.stringify({ email: lead.email }),
      })
      if (!res.ok) throw new Error(`the server answered ${res.status}`)
      // The server has removed the opt-out AND restored the lead's status/stage. Reload from it
      // instead of saving this tab's copy back (which may be out of date).
      await loadFromRedis()
      setNotInterested(prev => (prev || []).filter(l => (l.email || '').toLowerCase() !== (lead.email || '').toLowerCase()))
      toast(`${lead.name || lead.email} re-subscribed ✓`, 'success')
    } catch (e) {
      toast('Failed to re-subscribe: ' + e.message, 'error')
    }
  }

  async function release(h) {
    const label = (SUPPRESSION_META[h.type] || { label: h.type }).label
    if (!confirm(`Release the "${label}" on ${h.email}? Campaigns will be able to email this contact again.`)) return
    try {
      await releaseHold({ email: h.email, holdType: h.type, viewAs })
      setHolds(prev => (prev || []).filter(x => !(x.email === h.email && x.type === h.type)))
      await loadFromRedis()
      toast(`Hold released for ${h.email}`, 'success')
    } catch (e) { toast('Could not release the hold: ' + e.message, 'error') }
  }

  function exportCurrent() {
    const list = tab === 'interested' ? interested : tab === 'holds' ? holds : notInterested
    if (!list) { toast('This list has not loaded yet', 'info'); return }
    const csvCell = v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`
    let h, rows
    if (tab === 'holds') {
      h = ['Name', 'Email', 'Company', 'Hold type', 'Reason', 'Since']
      rows = list.map(l => [l.name, l.email, l.company || '', (SUPPRESSION_META[l.type] || { label: l.type }).label, l.reason || '', l.createdAt ? fmtDate(l.createdAt) : ''])
    } else {
      const isInterested = tab === 'interested'
      h = isInterested ? ['Name', 'Email', 'Company', 'Last Sent'] : ['Name', 'Email', 'Company', 'Unsubscribed Date', 'Source']
      const when = isInterested ? l => l.lastSent : l => l.unsubscribedAt || l.lastSent
      rows = list.map(l => [l.name, l.email, l.company || '', when(l) ? fmtDate(when(l)) : '', ...(isInterested ? [] : [l.source || ''])])
    }
    downloadText(`${tab}.csv`, '﻿' + [h, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n'))
    toast(`Exported ${list.length} contacts`, 'success')
  }

  // A count is shown only when it is KNOWN; otherwise "…" (first load) — never a made-up 0.
  const n = (list) => list === null ? '…' : list.length
  const syncLabel = syncedAt ? new Date(syncedAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : null
  const anyError = Object.keys(errors).length > 0
  const current = tab === 'interested' ? interested : tab === 'holds' ? holds : notInterested
  const currentErr = tab === 'interested' ? errors.interested : tab === 'holds' ? errors.holds : errors.notInterested

  const TABS = [
    { id: 'interested',     label: 'Interested',     icon: ThumbsUp,    list: interested,    on: 'bg-emerald-500 text-white shadow', off: 'hover:bg-emerald-50', pill: 'bg-emerald-400 text-white' },
    { id: 'not-interested', label: 'Not Interested', icon: ThumbsDown,  list: notInterested, on: 'bg-red-500 text-white shadow',     off: 'hover:bg-red-50',     pill: 'bg-red-400 text-white' },
    { id: 'holds',          label: 'On hold',        icon: PauseCircle, list: holds,         on: 'bg-purple-600 text-white shadow',  off: 'hover:bg-purple-50',  pill: 'bg-purple-400 text-white' },
  ]

  return (
    <div>
      <PageHeader title="Interests" subtitle={`${n(interested)} interested · ${n(notInterested)} not interested · ${n(holds)} on hold`}>
        <div className="flex gap-2 items-center">
          <Btn variant="secondary" onClick={loadData} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
          </Btn>
          <Btn variant="secondary" onClick={exportCurrent} disabled={current === null}>
            <Download size={14} /> Export CSV
          </Btn>
        </div>
      </PageHeader>

      {/* Sync status — always visible, so it is clear how fresh the numbers are */}
      <div className={`mb-4 px-4 py-2 rounded-lg text-xs flex items-center gap-2 border ${anyError ? 'bg-red-50 border-red-200 text-red-700' : loading ? 'bg-blue-50 border-blue-200 text-blue-700' : 'bg-slate-50 border-slate-200 text-slate-500'}`}>
        {loading ? <RefreshCw size={12} className="animate-spin" /> : anyError ? <AlertTriangle size={12} /> : <span>✓</span>}
        <span>
          {loading
            ? (syncLabel ? <>Refreshing… the numbers below are the last known ones, from <b>{syncLabel}</b>.</> : <>Loading for the first time — counts appear when the server has answered.</>)
            : anyError
              ? <>Could not refresh {Object.keys(errors).map(k => k === 'notInterested' ? 'not-interested' : k).join(', ')} ({Object.values(errors)[0]}). {syncLabel ? <>Showing the last successful sync from <b>{syncLabel}</b>.</> : 'Nothing has loaded yet.'} <button className="underline font-semibold" onClick={loadData}>Try again</button></>
              : <>Last successful sync: <b>{syncLabel}</b></>}
        </span>
      </div>

      {/* Tabs */}
      <div className="flex gap-2 mb-4 flex-wrap">
        {TABS.map(t => (
          <button key={t.id} onClick={() => setTab(t.id)}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold transition-colors ${tab === t.id ? t.on : `bg-white text-slate-600 border border-slate-200 ${t.off}`}`}>
            <t.icon size={14} />
            {t.label}
            <span className={`text-xs px-1.5 py-0.5 rounded-full font-bold ${tab === t.id ? t.pill : 'bg-slate-100 text-slate-500'}`}>{n(t.list)}</span>
          </button>
        ))}
      </div>

      {current === null ? (
        /* nothing known yet for this tab: say so — do not draw an empty table */
        <div className="card p-16 text-center text-slate-400">
          {currentErr
            ? <><AlertTriangle size={24} className="mx-auto mb-3 text-red-400" /><div className="text-red-600 font-semibold">This list could not be loaded</div><div className="text-xs mt-1">{currentErr}</div><Btn variant="secondary" className="mt-4" onClick={loadData}>Try again</Btn></>
            : <><RefreshCw size={24} className="animate-spin mx-auto mb-3" />Loading…</>}
        </div>
      ) : tab === 'interested' ? (
        current.length === 0 ? (
          <div className="card p-16">
            <Empty icon={ThumbsUp} title="No interested leads yet"
              sub="Leads who press 'Yes, I'm Interested' in your emails will appear here" />
          </div>
        ) : (
          <div className={`card overflow-hidden ${loading ? 'opacity-70' : ''}`}>
            <div className="px-5 py-3 bg-emerald-50 border-b border-emerald-200 text-sm text-emerald-700 font-medium">
              🎉 These leads pressed Interested — they have been moved to the <strong>DEMO</strong> pipeline stage.
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[500px]">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200">
                    {['Name', 'Email', 'Company', 'Responded'].map(h => (
                      <th key={h} className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {current.map(l => (
                    <tr key={l.id + l.email} className="border-b border-slate-100 hover:bg-emerald-50">
                      <td className="px-4 py-3 font-semibold text-slate-900">{l.name || '—'}</td>
                      <td className="px-4 py-3 text-slate-500 font-mono text-xs">{l.email}</td>
                      <td className="px-4 py-3 text-slate-600">{l.company || '—'}</td>
                      <td className="px-4 py-3 text-slate-400 text-xs">{fmtDate(l.lastSent)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-3 border-t border-slate-100 bg-slate-50 text-xs text-slate-500">
              {current.length} interested contacts — moved to DEMO stage
            </div>
          </div>
        )
      ) : tab === 'holds' ? (
        current.length === 0 ? (
          <div className="card p-16">
            <Empty icon={PauseCircle} title="Nobody is on hold"
              sub="Select leads on the Leads page and choose 'Put on hold' (closure hold or active conversation). A reply to a campaign email puts the contact on an active-conversation hold automatically." />
          </div>
        ) : (
          <div className={`card overflow-hidden ${loading ? 'opacity-70' : ''}`}>
            <div className="px-5 py-3 bg-purple-50 border-b border-purple-200 text-sm text-purple-800 font-medium">
              ⏸ These contacts are on hold. No campaign, drip or single email is sent to them until the hold is released.
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[650px]">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200">
                    {['Name', 'Email', 'Company', 'Hold', 'Reason', 'Since', 'Actions'].map(h => (
                      <th key={h} className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {current.map(h => {
                    const m = SUPPRESSION_META[h.type] || { label: h.type, icon: '⛔', cls: 'bg-slate-200 text-slate-700' }
                    return (
                      <tr key={h.email + h.type} className="border-b border-slate-100 hover:bg-slate-50">
                        <td className="px-4 py-3 font-semibold text-slate-900">{h.name || '—'}</td>
                        <td className="px-4 py-3 text-slate-500 font-mono text-xs">{h.email}</td>
                        <td className="px-4 py-3 text-slate-600">{h.company || '—'}</td>
                        <td className="px-4 py-3"><span className={`badge text-[11px] font-bold ${m.cls}`}>{m.icon} {m.label}</span></td>
                        <td className="px-4 py-3 text-slate-600 text-xs">{h.reason || '—'}</td>
                        <td className="px-4 py-3 text-slate-400 text-xs">{fmtDate(h.createdAt)}</td>
                        <td className="px-4 py-3"><Btn variant="ghost" size="sm" onClick={() => release(h)}>▶ Release</Btn></td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-3 border-t border-slate-100 bg-slate-50 text-xs text-slate-500">{current.length} hold(s)</div>
          </div>
        )
      ) : (
        current.length === 0 ? (
          <div className="card p-16">
            <Empty icon={ThumbsDown} title="No unsubscribed contacts"
              sub="Contacts who press 'Not Interested' or unsubscribe will appear here" />
          </div>
        ) : (
          <div className={`card overflow-hidden ${loading ? 'opacity-70' : ''}`}>
            <div className="px-5 py-3 bg-amber-50 border-b border-amber-200 text-sm text-amber-700 font-medium">
              ⚠ These contacts have opted out. They will be automatically skipped in all campaigns.
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[550px]">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200">
                    {['Name', 'Email', 'Company', 'Opted out', 'Actions'].map(h => (
                      <th key={h} className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {current.map(l => (
                    <tr key={l.id + l.email} className="border-b border-slate-100 hover:bg-slate-50">
                      <td className="px-4 py-3 font-semibold text-slate-900">{l.name || '—'}</td>
                      <td className="px-4 py-3 text-slate-500 font-mono text-xs">{l.email}</td>
                      <td className="px-4 py-3 text-slate-600">{l.company || '—'}</td>
                      <td className="px-4 py-3 text-slate-400 text-xs">{fmtDate(l.unsubscribedAt || l.lastSent)}</td>
                      <td className="px-4 py-3">
                        <Btn variant="ghost" size="sm" onClick={() => resubscribe(l)}>↩ Re-subscribe</Btn>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-3 border-t border-slate-100 bg-slate-50 text-xs text-slate-500">
              {current.length} unsubscribed contacts
            </div>
          </div>
        )
      )}
    </div>
  )
}
