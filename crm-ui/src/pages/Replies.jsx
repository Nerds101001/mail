// Replies — every answer found in the connected Gmail mailboxes, in one place.
// The server (api/_replies.js) reads the mailboxes every 5 minutes, matches each new message to a lead
// (same Gmail thread → same address → same company domain) and sorts it: a person's reply, a "remove me",
// an automatic reply, or a bounce. Here you filter them and decide what happens next.
import { useState, useEffect, useCallback } from 'react'
import { useCRM } from '../store'
import { PageHeader, Btn, Empty, toast } from '../components/ui'
import { authHeader, vaQuery } from '../components/Suppression'
import { RefreshCw, Search as SearchIcon, ExternalLink, Inbox, ThumbsUp, ThumbsDown, PauseCircle, Check, RotateCcw } from 'lucide-react'

export const REPLY_KINDS = {
  reply:       { label: 'Reply',          plural: 'Replies',              cls: 'bg-emerald-100 text-emerald-800', icon: '↩',  hint: 'A person answered' },
  unsubscribe: { label: 'Said no',        plural: 'Said no / remove me',  cls: 'bg-slate-200 text-slate-700',     icon: '🚫', hint: 'They answered "no thanks" / "remove me" — opted out automatically (restore on the Interests page if that was wrong)' },
  auto:        { label: 'Auto-reply',     plural: 'Auto-replies',         cls: 'bg-amber-100 text-amber-800',     icon: '🤖', hint: 'Out-of-office / automatic answer — not a person' },
  bounce:      { label: 'Bounce',         plural: 'Bounces',              cls: 'bg-red-100 text-red-700',         icon: '📪', hint: 'The mail server said the email could not be delivered' },
}
const OUTCOME = { interested: '👍 Interested', 'not-interested': '👎 Not interested', hold: '⏸ On hold', done: '✓ Done' }

export function ago(ms) {
  if (!ms) return ''
  const s = Math.max(0, Date.now() - Number(ms)) / 1000
  if (s < 90) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  const d = Math.round(s / 86400)
  return d === 1 ? 'yesterday' : `${d} days ago`
}
const when = ms => ms ? new Date(Number(ms)).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : ''

export default function Replies() {
  const { viewAs, loadFromRedis } = useCRM()
  const [data, setData]         = useState(null)      // null = not loaded yet (never shown as "0 replies")
  const [loading, setLoading]   = useState(false)
  const [error, setError]       = useState('')
  const [scanning, setScanning] = useState(false)
  const [busy, setBusy]         = useState(null)      // id of the reply an action is running on
  const [kind, setKind]         = useState('')
  const [campaign, setCampaign] = useState('')
  const [q, setQ]               = useState('')
  const [qLive, setQLive]       = useState('')
  const [days, setDays]         = useState('')
  const [handled, setHandled]   = useState('')

  const load = useCallback(async () => {
    setLoading(true); setError('')
    try {
      const p = new URLSearchParams({ type: 'replies' })
      if (kind) p.set('kind', kind)
      if (campaign) p.set('campaign', campaign)
      if (q) p.set('q', q)
      if (days) p.set('from', String(Date.now() - Number(days) * 86400000))
      if (handled) p.set('handled', handled)
      const r = await fetch('/api/data?' + p.toString() + vaQuery(viewAs), { headers: authHeader() })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || `the server answered ${r.status}`)
      setData(d)
    } catch (e) { setError(e.message) }       // what was on screen stays — an error is not "no replies"
    setLoading(false)
  }, [kind, campaign, q, days, handled, viewAs])

  useEffect(() => { load() }, [load])

  async function post(body) {
    const r = await fetch('/api/data?type=replies' + vaQuery(viewAs), { method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeader() }, body: JSON.stringify(body) })
    const d = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(d.error || `the server answered ${r.status}`)
    return d
  }

  async function scan() {
    setScanning(true)
    try {
      const d = await post({ action: 'scan' })
      if (!d.ok) toast(d.reason === 'Gmail not connected' ? 'No Gmail mailbox is connected — connect one in Settings' : 'The mailbox could not be read — see the note at the top', 'error')
      else if (d.found) { toast(`${d.found} new message${d.found === 1 ? '' : 's'} matched to leads`, 'success'); loadFromRedis?.() }
      else toast(`Checked ${d.checked} new message${d.checked === 1 ? '' : 's'} — nothing from your leads`, 'info')
      await load()
    } catch (e) { toast('Check failed: ' + e.message, 'error') }
    setScanning(false)
  }

  async function act(r, action, extra = {}) {
    if (action === 'not-interested' && !window.confirm(`Opt out ${r.lead_email}?\n\nThey will not be emailed again (you can restore them on the Interests page).`)) return
    setBusy(r.id)
    try {
      await post({ action, id: r.id, ...extra })
      toast(action === 'interested' ? 'Marked Interested — stage moved to DEMO' : action === 'not-interested' ? 'Opted out' : action === 'hold' ? 'Put on hold' : extra.handled === false ? 'Re-opened' : 'Marked done', 'success')
      if (action !== 'handled') loadFromRedis?.()
      await load()
    } catch (e) { toast(e.message, 'error') }
    setBusy(null)
  }

  const st = data?.status
  const boxes = st?.mailboxes || []
  const counts = data?.counts || {}
  const all = Object.values(counts).reduce((a, b) => a + b, 0)
  const list = data?.replies || []

  return (
    <div>
      <PageHeader title="Replies" subtitle="Answers found in your connected Gmail mailboxes — checked automatically every 5 minutes">
        <Btn variant="primary" onClick={scan} disabled={scanning}><RefreshCw size={14} className={scanning ? 'animate-spin' : ''} /> {scanning ? 'Checking mailboxes…' : 'Check now'}</Btn>
      </PageHeader>

      {/* mailbox status — says plainly when nothing can be read */}
      <div className="card p-3 mb-4 text-xs">
        {data === null ? <span className="text-slate-500">Loading…</span>
          : !st ? <span className="text-slate-600">The mailboxes have not been checked yet. Press <b>Check now</b>.</span>
          : !boxes.length ? <span className="text-red-600 font-semibold">⚠ {st.reason || 'No Gmail mailbox is connected'} — replies cannot be tracked until one is connected in Settings.</span>
          : <div className="flex flex-wrap gap-x-5 gap-y-1">
              {boxes.map(b => b.ok
                ? <span key={b.mailbox} className="text-slate-600"><span className="text-emerald-600">●</span> <b>{b.mailbox}</b> · checked {ago(b.lastScan)}{b.truncated ? ' · more mail waiting, will continue on the next check' : ''}{b.failed ? ` · ${b.failed} message(s) will be retried` : ''}</span>
                : <span key={b.mailbox} className="text-red-600"><span>●</span> <b>{b.mailbox}</b> · could not be read: {b.error}</span>)}
            </div>}
      </div>

      {/* kind chips */}
      <div className="flex gap-2 mb-3 flex-wrap">
        <button onClick={() => setKind('')} className={`badge text-xs px-3 py-1.5 ${!kind ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-700'}`}>All {data ? `· ${all}` : ''}</button>
        {Object.entries(REPLY_KINDS).map(([k, m]) => (
          <button key={k} onClick={() => setKind(kind === k ? '' : k)} title={m.hint} className={`badge text-xs px-3 py-1.5 ${kind === k ? 'bg-indigo-600 text-white' : m.cls}`}>{m.icon} {m.plural} {data ? `· ${counts[k] || 0}` : ''}</button>
        ))}
      </div>

      {/* filters */}
      <div className="card p-3 mb-4">
        <form className="flex gap-2 flex-wrap items-center" onSubmit={e => { e.preventDefault(); setQ(qLive.trim()) }}>
          <div className="relative flex-1 min-w-[220px]">
            <SearchIcon size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input className="input pl-9" placeholder="Name, email, company or words in the reply — press Enter" value={qLive} onChange={e => setQLive(e.target.value)} />
          </div>
          <select className="input w-56" value={campaign} onChange={e => setCampaign(e.target.value)}>
            <option value="">All campaigns</option>
            {(data?.campaigns || []).map(c => <option key={c.id} value={c.id}>{c.name} ({c.n})</option>)}
          </select>
          <select className="input w-36" value={days} onChange={e => setDays(e.target.value)}>
            <option value="">Any time</option><option value="1">Last 24 hours</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option>
          </select>
          <select className="input w-36" value={handled} onChange={e => setHandled(e.target.value)}>
            <option value="">Open + done</option><option value="0">Open only</option><option value="1">Done only</option>
          </select>
          {(q || campaign || days || handled || kind) && <button type="button" className="text-xs text-indigo-600 underline" onClick={() => { setQ(''); setQLive(''); setCampaign(''); setDays(''); setHandled(''); setKind('') }}>clear filters</button>}
        </form>
        {error && <div className="mt-2 text-sm text-red-600">Could not load: {error}. {data ? 'The list below is from the last successful load.' : ''}</div>}
      </div>

      {data === null && !error ? <div className="card p-8 text-center text-sm text-slate-500"><RefreshCw size={16} className="animate-spin inline mr-2" />Loading replies…</div>
        : !list.length ? <Empty icon={Inbox} title={all || q || campaign || days || handled ? 'Nothing matches these filters' : 'No replies found yet'} sub={all ? 'Change or clear the filters above.' : 'When a lead answers one of your emails it appears here within 5 minutes.'} />
        : <div className={`space-y-2 ${loading ? 'opacity-60' : ''}`}>
            {list.map(r => {
              const m = REPLY_KINDS[r.kind] || REPLY_KINDS.reply
              const other = r.from_email && r.lead_email && r.from_email.toLowerCase() !== r.lead_email.toLowerCase()
              const person = r.kind === 'reply' || r.kind === 'unsubscribe'
              return (
                <div key={r.id} className={`card p-4 ${r.handled ? 'opacity-70' : ''}`}>
                  <div className="flex items-start gap-3 flex-wrap">
                    <div className="flex-1 min-w-[260px]">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className={`badge text-[11px] font-bold ${m.cls}`} title={m.hint}>{m.icon} {m.label}</span>
                        <span className="font-semibold text-slate-800">{r.lead_name || r.lead_email || r.from_email}</span>
                        {r.lead_company && <span className="text-sm text-slate-500">· {r.lead_company}</span>}
                        {r.handled && <span className="badge text-[10px] bg-slate-100 text-slate-600">{OUTCOME[r.outcome] || '✓ Done'}</span>}
                      </div>
                      <div className="text-xs text-slate-500 mt-0.5">
                        {r.lead_email}
                        {other && r.kind !== 'bounce' && <span className="text-amber-700"> · answered from <b>{r.from_email}</b>{r.matched_by === 'domain' ? ' (same company, different address)' : ''}</span>}
                        {r.campaign_name && <span> · campaign: <b>{r.campaign_name}</b></span>}
                      </div>
                      {r.subject && <div className="text-sm font-medium text-slate-700 mt-2">{r.subject}</div>}
                      {r.snippet && <div className="text-sm text-slate-600 mt-0.5 break-words">{r.snippet}</div>}
                    </div>
                    <div className="text-right text-xs text-slate-500 whitespace-nowrap">
                      <div className="font-semibold text-slate-700">{ago(r.received_at)}</div>
                      <div>{when(r.received_at)}</div>
                      <div className="text-[10px] mt-0.5">in {r.mailbox}</div>
                    </div>
                  </div>
                  <div className="flex gap-2 flex-wrap mt-3">
                    {r.gmailUrl && <a className="btn-secondary text-xs !px-3 !py-1.5 inline-flex items-center gap-1.5" href={r.gmailUrl} target="_blank" rel="noreferrer"><ExternalLink size={13} /> Open in Gmail</a>}
                    {person && !r.handled && <>
                      {r.kind === 'reply' && <Btn size="sm" variant="secondary" disabled={busy === r.id} onClick={() => act(r, 'interested')}><ThumbsUp size={13} /> Interested</Btn>}
                      {r.kind === 'reply' && <Btn size="sm" variant="secondary" disabled={busy === r.id} onClick={() => act(r, 'not-interested')}><ThumbsDown size={13} /> Not interested</Btn>}
                      {r.kind === 'reply' && <Btn size="sm" variant="secondary" disabled={busy === r.id} onClick={() => act(r, 'hold')} title="Keeps them out of campaigns while you talk to them"><PauseCircle size={13} /> Keep on hold</Btn>}
                    </>}
                    {r.handled
                      ? <Btn size="sm" variant="secondary" disabled={busy === r.id} onClick={() => act(r, 'handled', { handled: false })}><RotateCcw size={13} /> Re-open</Btn>
                      : <Btn size="sm" variant="secondary" disabled={busy === r.id} onClick={() => act(r, 'handled', { handled: true })}><Check size={13} /> Done</Btn>}
                  </div>
                </div>
              )
            })}
            {data && data.total > list.length && <div className="text-center text-xs text-slate-500 py-2">Showing the newest {list.length} of {data.total}. Narrow the filters to see older ones.</div>}
          </div>}

      <p className="text-[11px] text-slate-400 mt-4">Only mail that arrives in a connected Gmail mailbox can be seen. A real reply puts the contact on an “Active conversation” hold so no campaign emails them while you talk; auto-replies do not.</p>
    </div>
  )
}
