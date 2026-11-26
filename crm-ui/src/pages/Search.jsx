// Find — one email, one domain or one company, across EVERYTHING: every batch/group (trash included),
// the opt-out list, holds, and the full send history. For duplicate checks and "what have we ever
// sent this business?". Shared mailbox providers (gmail.com …) are never treated as one business.
import { useState } from 'react'
import { useCRM } from '../store'
import { PageHeader, Btn, Empty, toast } from '../components/ui'
import { SuppressionBadges, SavedViews, authHeader, vaQuery } from '../components/Suppression'
import { fmtDate, STATUS_COLORS, STAGE_COLORS, SUPPRESSION_META } from '../utils'
import { Search as SearchIcon, RefreshCw } from 'lucide-react'

const MODES = [
  { id: 'auto',    label: 'Auto-detect' },
  { id: 'email',   label: 'Email' },
  { id: 'domain',  label: 'Domain' },
  { id: 'company', label: 'Company' },
]
const SEND_CLS = { SENT: 'bg-blue-100 text-blue-700', REPLIED: 'bg-emerald-100 text-emerald-700', FAILED: 'bg-red-100 text-red-700', BOUNCED: 'bg-red-100 text-red-700', SKIPPED: 'bg-slate-100 text-slate-500', PENDING: 'bg-yellow-100 text-yellow-700' }

export default function Search() {
  const { viewAs } = useCRM()
  const [q, setQ]             = useState('')
  const [mode, setMode]       = useState('auto')
  const [partial, setPartial] = useState(false)
  const [loading, setLoading] = useState(false)
  const [res, setRes]         = useState(null)
  const [error, setError]     = useState('')

  async function run(over) {
    const query = (over?.q ?? q).trim(), m = over?.mode ?? mode, p = over?.partial ?? partial
    if (query.length < 2) { toast('Type at least 2 characters', 'info'); return }
    setLoading(true); setError('')
    try {
      const r = await fetch(`/api/data?type=search&q=${encodeURIComponent(query)}&mode=${m}${p ? '&match=contains' : ''}` + vaQuery(viewAs), { headers: authHeader() })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || `the server answered ${r.status}`)
      setRes(d)
    } catch (e) { setError(e.message) }     // the previous result stays on screen — an error is not "nothing found"
    setLoading(false)
  }

  const total = res ? res.leads.length + res.optOuts.length + res.holds.length + res.sends.length : 0

  return (
    <div>
      <PageHeader title="Find" subtitle="Exact search by email, domain or company — across all batches, exclusion lists and send history" />

      <div className="card p-4 mb-4">
        <form className="flex gap-2 flex-wrap items-center" onSubmit={e => { e.preventDefault(); run() }}>
          <div className="relative flex-1 min-w-[240px]">
            <SearchIcon size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input className="input pl-9" autoFocus placeholder="name@company.com  ·  company.com  ·  Company Name Ltd" value={q} onChange={e => setQ(e.target.value)} />
          </div>
          <select className="input w-36" value={mode} onChange={e => setMode(e.target.value)}>{MODES.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}</select>
          <label className="text-xs text-slate-600 flex items-center gap-1.5" title="Off = exact match (best for duplicate checks). On = also finds partial matches."><input type="checkbox" checked={partial} onChange={e => setPartial(e.target.checked)} /> contains</label>
          <Btn variant="primary" type="submit" disabled={loading}>{loading ? <><RefreshCw size={14} className="animate-spin" /> Searching…</> : 'Search'}</Btn>
          <SavedViews page="search" current={{ q, mode, partial }} onApply={v => { setQ(v.q || ''); setMode(v.mode || 'auto'); setPartial(!!v.partial); run({ q: v.q || '', mode: v.mode || 'auto', partial: !!v.partial }) }} />
        </form>
        {error && <div className="mt-3 text-sm text-red-600">Search failed: {error}. {res ? 'The result below is from the previous search.' : ''}</div>}
      </div>

      {!res ? (
        <div className="card p-16"><Empty icon={SearchIcon} title="Search one contact or one business" sub="Email = exact address. Domain = everyone at that business. Company = exact company name. Tick 'contains' for partial matches." /></div>
      ) : res.sharedProvider ? (
        <div className="card px-5 py-4 bg-amber-50 border-amber-200 text-sm text-amber-800">⚠ {res.message}</div>
      ) : (
        <div className={loading ? 'opacity-60' : ''}>
          <div className="mb-3 text-sm text-slate-600">
            <b>{total}</b> record(s) for <span className="font-mono bg-slate-100 px-1.5 py-0.5 rounded">{res.q}</span> — searched as <b>{res.mode}</b>{res.partial ? ' (contains)' : ' (exact)'}
            {res.mode === 'company' && res.domains.length > 0 && <> · business domain{res.domains.length > 1 ? 's' : ''}: {res.domains.map(d => <button key={d} className="font-mono text-indigo-600 hover:underline mr-1" onClick={() => { setQ(d); setMode('domain'); run({ q: d, mode: 'domain' }) }}>{d}</button>)}</>}
          </div>

          {/* Leads */}
          <Section title={`Leads (${res.leads.length})`} note={res.leads.length > 1 ? 'More than one lead matches — check for duplicates.' : ''}>
            {res.leads.length === 0 ? <None /> : (
              <Table head={['Name', 'Email', 'Company', 'Original batch', 'Current group', 'Stage', 'Status', 'Mail safety', 'Last changed']}>
                {res.leads.map(l => {
                  const sc = STAGE_COLORS[l.pipelineStage] || STAGE_COLORS.COLD
                  return (
                    <tr key={l.owner + l.id} className="border-b border-slate-100">
                      <td className="px-3 py-2 font-semibold text-slate-900">{l.name || '—'}{l.deleted && <span className="badge text-[10px] bg-red-50 text-red-600 ml-1">in trash</span>}</td>
                      <td className="px-3 py-2 font-mono text-xs text-slate-600">{l.email}</td>
                      <td className="px-3 py-2 text-slate-600">{l.company || '—'}</td>
                      <td className="px-3 py-2 text-xs">{l.originalGroup || 'Default'}</td>
                      <td className="px-3 py-2 text-xs">{l.group || 'Default'}{(l.group || '') !== (l.originalGroup || '') && <span className="text-amber-600" title="Moved out of its original batch"> ↪ moved</span>}</td>
                      <td className="px-3 py-2"><span className={`badge text-[11px] ${sc.bg} ${sc.text}`}>{l.pipelineStage || 'COLD'}</span></td>
                      <td className="px-3 py-2"><span className={`badge text-[11px] ${STATUS_COLORS[l.status] || 'bg-slate-100 text-slate-600'}`}>{l.status || '—'}</span></td>
                      <td className="px-3 py-2">{l.suppression.length ? <SuppressionBadges lead={l} /> : <span className="text-xs text-emerald-600">no flag</span>}</td>
                      <td className="px-3 py-2 text-xs text-slate-400">{l.changedAt ? fmtDate(l.changedAt) : '—'}</td>
                    </tr>
                  )
                })}
              </Table>
            )}
          </Section>

          {/* Exclusion lists */}
          <Section title={`Opt-out list (${res.optOuts.length})`}>
            {res.optOuts.length === 0 ? <None /> : (
              <Table head={['Email', 'Name', 'Company', 'How', 'Opted out']}>
                {res.optOuts.map(o => <tr key={o.email} className="border-b border-slate-100"><td className="px-3 py-2 font-mono text-xs">{o.email}</td><td className="px-3 py-2">{o.name || '—'}</td><td className="px-3 py-2">{o.company || '—'}</td><td className="px-3 py-2 text-xs">{o.source || '—'}</td><td className="px-3 py-2 text-xs text-slate-400">{fmtDate(o.at)}</td></tr>)}
              </Table>
            )}
          </Section>
          <Section title={`Holds (${res.holds.length})`}>
            {res.holds.length === 0 ? <None /> : (
              <Table head={['Email', 'Name', 'Company', 'Hold', 'Reason', 'Since']}>
                {res.holds.map(h => { const m = SUPPRESSION_META[h.type] || { label: h.type, icon: '⛔', cls: 'bg-slate-200 text-slate-700' }
                  return <tr key={h.email + h.type} className="border-b border-slate-100"><td className="px-3 py-2 font-mono text-xs">{h.email}</td><td className="px-3 py-2">{h.name || '—'}</td><td className="px-3 py-2">{h.company || '—'}</td><td className="px-3 py-2"><span className={`badge text-[11px] font-bold ${m.cls}`}>{m.icon} {m.label}</span></td><td className="px-3 py-2 text-xs">{h.reason || '—'}</td><td className="px-3 py-2 text-xs text-slate-400">{fmtDate(h.at)}</td></tr> })}
              </Table>
            )}
          </Section>

          {/* Send history */}
          <Section title={`Send history (${res.sends.length}${res.sends.length >= 500 ? '+ — showing the newest 500' : ''})`}>
            {res.sends.length === 0 ? <None /> : (
              <Table head={['When', 'Campaign', 'To', 'Subject', 'Result', 'Sender', 'Response']}>
                {res.sends.map((s, i) => (
                  <tr key={i} className="border-b border-slate-100 align-top">
                    <td className="px-3 py-2 text-xs text-slate-500 whitespace-nowrap">{s.sentAt ? fmtDate(s.sentAt) : '—'}</td>
                    <td className="px-3 py-2 text-xs font-semibold text-slate-700">{s.campaign}</td>
                    <td className="px-3 py-2 font-mono text-xs">{s.email}</td>
                    <td className="px-3 py-2 text-xs text-slate-600 max-w-xs truncate" title={s.subject}>{s.subject || '—'}</td>
                    <td className="px-3 py-2"><span className={`badge text-[11px] ${SEND_CLS[s.status] || 'bg-slate-100 text-slate-600'}`}>{s.status}</span>{s.failureReason && <div className="text-[10px] text-red-500 mt-0.5 max-w-[220px]" title={s.failureReason}>{s.failureReason.slice(0, 70)}</div>}</td>
                    <td className="px-3 py-2 text-xs text-slate-500">{s.sender || '—'}</td>
                    <td className="px-3 py-2 text-xs">{s.interest === 'demo' ? '✅ pressed Interested' : s.interest === 'unsub' ? '🚫 pressed Not Interested' : '—'}</td>
                  </tr>
                ))}
              </Table>
            )}
          </Section>
        </div>
      )}
    </div>
  )
}

function Section({ title, note, children }) {
  return (
    <div className="card overflow-hidden mb-4">
      <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-sm font-bold text-slate-700 flex items-center gap-3">{title}{note && <span className="text-xs font-medium text-amber-600">⚠ {note}</span>}</div>
      {children}
    </div>
  )
}
function Table({ head, children }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm min-w-[640px]">
        <thead><tr className="border-b border-slate-200">{head.map(h => <th key={h} className="px-3 py-2 text-left text-[11px] font-bold text-slate-500 uppercase tracking-wide">{h}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  )
}
const None = () => <div className="px-4 py-3 text-xs text-slate-400">Nothing found here.</div>
