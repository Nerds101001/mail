// Pre-send preview — the ONE screen that shows exactly what will go out before a campaign is run or
// scheduled: final recipients, everyone excluded (with the reason), From / Reply-To, the final copy of
// every variant, tracking + buttons, timing/timezone, and the daily allowance that is left.
// Nothing is sent or saved until the confirm button at the bottom is pressed.
import { useState, useEffect, useMemo } from 'react'
import { Modal, Btn } from './ui'
import { useAllowance, downloadText, authHeader, vaQuery } from './Suppression'
import { SUPPRESSION_META } from '../utils'

const IST = ms => new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' IST'
const csvCell = v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`

export default function SendPreview({ open, kind, onClose, onConfirm, busy,
  campaignName, targets, excluded, senderProfiles, senderName, replyTo, mode, customSubj, customBody, variants,
  showInterested, showNotInterested, attachmentNames, scheduleAt, rate, batch, viewAs, usePersonalization }) {
  const [isTest, setIsTest]   = useState(false)
  const [details, setDetails] = useState(null)       // leadId → [{type, reason, at}] (null = still loading)
  const [showAll, setShowAll] = useState(false)
  const [showAllEx, setShowAllEx] = useState(false)
  const [ack, setAck]         = useState(false)
  const allowance = useAllowance(viewAs, [open])

  useEffect(() => {
    if (!open) return
    setIsTest(/\b(test|internal)\b/i.test(campaignName || '')); setAck(false); setShowAll(false); setShowAllEx(false); setDetails(null)
    fetch('/api/data?type=suppression' + vaQuery(viewAs), { headers: authHeader() })
      .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
      .then(d => setDetails(Object.fromEntries((d.suppressed || []).map(x => [x.leadId, x.flags]))))
      .catch(() => setDetails({}))
  }, [open]) // eslint-disable-line

  const senderKeys = (senderProfiles || []).map(p => String(p.user || p.email || '').toLowerCase())
  const mine = useMemo(() => (allowance.senders || []).filter(s => senderKeys.includes(s.sender)), [allowance.senders, senderKeys.join('|')]) // eslint-disable-line
  const remaining = mine.reduce((n, s) => n + s.remaining, 0)
  const overCap = !allowance.loading && !allowance.error && mine.length > 0 && targets.length > remaining
  const smtpOnly = kind === 'schedule' && (senderProfiles || []).length > 0 && (senderProfiles || []).every(p => p.type === 'smtp')

  const exRows = excluded.map(({ lead, reason }) => {
    const flags = details && details[lead.id]
    const f = flags && flags.find(x => x.type === reason.code)
    return { lead, label: reason.label, detail: f ? f.reason : '', at: f ? f.at : null }
  })
  const exByReason = exRows.reduce((m, r) => { m[r.label] = (m[r.label] || 0) + 1; return m }, {})

  function downloadExclusions() {
    const head = ['lead_id', 'name', 'email', 'company', 'group', 'excluded_because', 'detail', 'since']
    const rows = exRows.map(r => [r.lead.id, r.lead.name, r.lead.email, r.lead.company, r.lead.group || 'Default', r.label, r.detail, r.at ? new Date(r.at).toISOString() : ''])
    downloadText(`exclusion-report-${(campaignName || 'campaign').replace(/[^\w-]+/g, '_')}.csv`, '﻿' + [head, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n'))
  }
  function downloadRecipients() {
    const head = ['lead_id', 'name', 'email', 'company', 'group']
    downloadText(`recipients-${(campaignName || 'campaign').replace(/[^\w-]+/g, '_')}.csv`, '﻿' + [head, ...targets.map(l => [l.id, l.name, l.email, l.company, l.group || 'Default'])].map(r => r.map(csvCell).join(',')).join('\r\n'))
  }

  const copies = mode === 'custom' ? [{ subject: customSubj, body: customBody, label: 'Your own copy' }] : (variants || []).map((v, i) => ({ ...v, label: `Variant ${i + 1} of ${variants.length}` }))
  const shown = showAll ? targets : targets.slice(0, 12)
  const shownEx = showAllEx ? exRows : exRows.slice(0, 12)
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone

  return (
    <Modal open={open} onClose={busy ? () => {} : onClose} title={`${kind === 'schedule' ? 'Schedule' : 'Run'} — final check: ${campaignName || ''}`} width="max-w-4xl">
      <div className="space-y-4 max-h-[72vh] overflow-y-auto pr-1 text-sm">

        {/* What happens */}
        <div className={`rounded-lg px-4 py-3 border ${kind === 'schedule' ? 'bg-indigo-50 border-indigo-200 text-indigo-900' : 'bg-blue-50 border-blue-200 text-blue-900'}`}>
          {kind === 'schedule' ? (
            <>
              <div className="font-bold">⏰ Runs on the server at {IST(scheduleAt)} <span className="font-normal text-xs">({new Date(scheduleAt).toLocaleString()} in your browser's timezone, {tz})</span></div>
              <div className="text-xs mt-1">The server starts it by itself — <b>no browser page needs to be open</b>. It sends exactly the recipient list and copy shown below (stored with the schedule). If the daily cap is reached, the rest is queued and continues automatically 24 hours later.</div>
            </>
          ) : (
            <>
              <div className="font-bold">▶ Starts now, in THIS browser tab</div>
              <div className="text-xs mt-1"><b>Keep this tab open</b> until it finishes. If the tab is closed or reloaded the campaign pauses; the unsent recipients stay queued and can be resumed from Campaign History. One email every {rate || 0}s{batch ? `, in batches of ${batch}` : ''}.</div>
            </>
          )}
        </div>
        {smtpOnly && <div className="rounded-lg px-4 py-3 border bg-red-50 border-red-200 text-red-800 text-xs"><b>These senders are SMTP accounts.</b> SMTP passwords are not kept on the server, so a server-side scheduled run cannot send through them. Select a connected Gmail sender for scheduled campaigns, or use "Run Campaign" with this tab open.</div>}

        <div className="grid md:grid-cols-2 gap-4">
          {/* From / Reply-To / allowance */}
          <div className="border border-slate-200 rounded-lg p-3">
            <div className="text-xs font-bold text-slate-500 uppercase mb-2">From · Reply-To · daily allowance</div>
            <div className="text-xs text-slate-600 mb-2">Display name: <b>{senderName || '—'}</b> · Reply-To: <b>{replyTo || '(the sender address)'}</b></div>
            {(senderProfiles || []).map(p => {
              const key = String(p.user || p.email || '').toLowerCase(); const a = mine.find(s => s.sender === key)
              return (
                <div key={p.id || key} className="flex items-center justify-between text-xs py-1 border-t border-slate-100">
                  <span className="font-mono">{p.alias || p.user || p.email} <span className="text-slate-400">({p.type})</span></span>
                  <span>{allowance.loading ? <span className="text-slate-400">checking…</span> : allowance.error ? <span className="text-red-500">allowance unknown</span> : a
                    ? <span className={a.remaining === 0 ? 'text-red-600 font-bold' : 'text-slate-700'}>{a.remaining} left today <span className="text-slate-400">({a.used}/{a.cap} used in last 24 h)</span></span>
                    : <span className="text-slate-400">—</span>}</span>
                </div>
              )
            })}
            {allowance.error && <div className="text-xs text-red-600 mt-1">Could not read the allowance ({allowance.error}). The server still enforces the cap on every send.</div>}
            {overCap && <div className="mt-2 text-xs rounded bg-amber-50 border border-amber-200 text-amber-800 px-2 py-1.5"><b>{targets.length} recipients but only {remaining} sends left today.</b> The first {remaining} go out; the other {targets.length - remaining} stay queued and continue automatically after 24 h. The cap is enforced by the server and cannot be exceeded.</div>}
          </div>

          {/* Tracking / buttons / attachments */}
          <div className="border border-slate-200 rounded-lg p-3">
            <div className="text-xs font-bold text-slate-500 uppercase mb-2">In every email</div>
            <ul className="text-xs text-slate-600 space-y-1">
              <li>📈 Open tracking pixel: <b>yes</b> · links are click-tracked: <b>yes</b></li>
              <li>🔘 "Yes, I'm Interested" button: <b>{showInterested ? 'yes' : 'no'}</b> · "Not Interested" button: <b>{showNotInterested ? 'yes' : 'no'}</b></li>
              <li>📎 Attachments: <b>{attachmentNames && attachmentNames.length ? attachmentNames.join(', ') : 'none'}</b></li>
              <li>✍ Signature: the one saved in Settings (else the sender's Gmail signature)</li>
              <li>🧩 Personalisation from lead notes: <b>{usePersonalization ? 'on' : 'off'}</b> · [Name] / [Company] are filled per recipient</li>
            </ul>
          </div>
        </div>

        {/* Copy */}
        <div className="border border-slate-200 rounded-lg p-3">
          <div className="text-xs font-bold text-slate-500 uppercase mb-2">Final copy {mode === 'custom' ? '(custom — sent exactly as written)' : `(${copies.length} AI variant${copies.length === 1 ? '' : 's'}, rotated across recipients)`}</div>
          {copies.length === 0 && <div className="text-xs text-red-600">No copy — generate variants or write a custom email first.</div>}
          {copies.map((c, i) => (
            <details key={i} open={i === 0} className="mb-2 border border-slate-100 rounded">
              <summary className="cursor-pointer px-3 py-1.5 text-xs bg-slate-50"><b>{c.label}</b> — Subject: <span className="text-slate-800">{c.subject || '(empty)'}</span></summary>
              <pre className="whitespace-pre-wrap text-xs text-slate-700 px-3 py-2 font-sans">{c.body || '(empty)'}</pre>
            </details>
          ))}
        </div>

        {/* Recipients */}
        <div className="border border-emerald-200 rounded-lg p-3">
          <div className="flex items-center justify-between mb-2">
            <div className="text-xs font-bold text-emerald-700 uppercase">Will receive it — {targets.length} recipient{targets.length === 1 ? '' : 's'}</div>
            <button className="text-xs text-indigo-600 hover:underline" onClick={downloadRecipients}>Download list (CSV)</button>
          </div>
          <div className="text-xs text-slate-600 grid md:grid-cols-2 gap-x-4">
            {shown.map(l => <div key={l.id} className="truncate py-0.5"><span className="font-mono">{l.email}</span> <span className="text-slate-400">— {l.name || '?'}{l.company ? ', ' + l.company : ''} · {l.group || 'Default'}</span></div>)}
          </div>
          {targets.length > 12 && <button className="text-xs text-indigo-600 hover:underline mt-1" onClick={() => setShowAll(s => !s)}>{showAll ? 'Show fewer' : `Show all ${targets.length}`}</button>}
        </div>

        {/* Exclusions */}
        <div className="border border-red-200 rounded-lg p-3">
          <div className="flex items-center justify-between mb-2">
            <div className="text-xs font-bold text-red-700 uppercase">Excluded from this audience — {exRows.length}</div>
            {exRows.length > 0 && <button className="text-xs text-indigo-600 hover:underline" onClick={downloadExclusions}>Download exclusion report (CSV)</button>}
          </div>
          {exRows.length === 0 ? <div className="text-xs text-slate-500">Nobody in this audience is excluded.</div> : (<>
            <div className="flex flex-wrap gap-1.5 mb-2">{Object.entries(exByReason).map(([k, v]) => <span key={k} className="badge text-[11px] bg-red-50 text-red-700">{k}: {v}</span>)}</div>
            <div className="text-xs text-slate-600">
              {shownEx.map(r => <div key={r.lead.id} className="truncate py-0.5"><span className="font-mono">{r.lead.email || '(no email)'}</span> <span className="text-red-600 font-semibold">— {r.label}</span>{r.detail && <span className="text-slate-400"> ({r.detail})</span>} <span className="text-slate-400">· {r.lead.status || '—'} · {r.lead.group || 'Default'}</span></div>)}
            </div>
            {exRows.length > 12 && <button className="text-xs text-indigo-600 hover:underline mt-1" onClick={() => setShowAllEx(s => !s)}>{showAllEx ? 'Show fewer' : `Show all ${exRows.length}`}</button>}
            <div className="text-[11px] text-slate-400 mt-2">A lead can say VALID and sit in a normal group and still be listed here — the badge ({Object.values(SUPPRESSION_META).map(m => m.label).join(' / ')}) is what decides. The server refuses these addresses again at send time.</div>
          </>)}
        </div>

        <label className="flex items-center gap-2 text-xs text-slate-700"><input type="checkbox" checked={isTest} onChange={e => setIsTest(e.target.checked)} /> This is an <b>internal test send</b> — label it "TEST" in Campaign History and keep it out of the real campaign numbers</label>
        <label className="flex items-center gap-2 text-xs text-slate-700"><input type="checkbox" checked={ack} onChange={e => setAck(e.target.checked)} /> I have checked the recipients, the exclusions and the copy above</label>
      </div>

      <div className="flex justify-end gap-2 mt-4 pt-3 border-t border-slate-100">
        <Btn variant="secondary" onClick={onClose} disabled={busy}>Back to editing</Btn>
        <Btn variant="primary" disabled={busy || !ack || targets.length === 0 || copies.length === 0 || smtpOnly} onClick={() => onConfirm(isTest)}>
          {busy ? 'Working…' : kind === 'schedule' ? `Schedule for ${targets.length} recipient${targets.length === 1 ? '' : 's'}` : `Send to ${targets.length} recipient${targets.length === 1 ? '' : 's'} now`}
        </Btn>
      </div>
    </Modal>
  )
}
