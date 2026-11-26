// Delivery + engagement numbers for ONE campaign, with the campaign's name on top so they can never
// be mistaken for the total of all campaigns. Wording is deliberate (see api/_report.js):
// "accepted by the mail server" is not "delivered", and an "open" is not a confirmed human read.
import { useState, useEffect } from 'react'
import { authHeader, vaQuery } from './Suppression'

const Cell = ({ n, label, hint, tone = 'slate' }) => (
  <div className="px-3 py-2 rounded-lg bg-white border border-slate-200 min-w-[104px]" title={hint}>
    <div className={`text-lg font-bold text-${tone}-600 leading-tight`}>{n}</div>
    <div className="text-[10px] text-slate-500 leading-tight">{label}</div>
  </div>
)
export const TestBadge = () => <span className="text-[10px] font-bold bg-fuchsia-100 text-fuchsia-700 px-2 py-0.5 rounded-full whitespace-nowrap" title="Internal test send — not counted in the real campaign totals">🧪 TEST</span>

// Pass `report` when the numbers are already loaded (Analytics); otherwise give `campaignId` and it fetches.
export default function CampaignReport({ campaignId, report: given, viewAs, refreshKey }) {
  const [report, setReport] = useState(given || null)
  const [skips, setSkips]   = useState([])
  const [state, setState]   = useState(given ? 'ok' : 'loading')   // loading | ok | error
  const [at, setAt]         = useState(given ? Date.now() : null)

  useEffect(() => {
    if (given) { setReport(given); setState('ok'); return }
    if (!campaignId) return
    let dead = false
    setState(s => (s === 'ok' ? 'refreshing' : 'loading'))
    fetch(`/api/data?type=campaign-report&id=${encodeURIComponent(campaignId)}` + vaQuery(viewAs), { headers: authHeader() })
      .then(async r => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`); return d })
      .then(d => { if (!dead) { setReport(d.report); setSkips(d.skipReasons || []); setAt(d.generatedAt); setState('ok') } })
      .catch(() => { if (!dead) setState(s => (s === 'refreshing' ? 'stale' : 'error')) })
    return () => { dead = true }
  }, [campaignId, given, viewAs, refreshKey]) // eslint-disable-line

  if (!report) return (
    <div className="px-5 py-3 text-xs border-b border-slate-100 bg-slate-50 text-slate-500">
      {state === 'error' ? '⚠ The numbers for this campaign could not be loaded — nothing is shown rather than a wrong figure.' : 'Loading this campaign\'s numbers…'}
    </div>
  )
  const r = report
  const SKIP_LABEL = { UNSUBSCRIBED: 'opted out', FAILED_BEFORE: 'an earlier email failed', HOLD_CLOSURE: 'closure hold', HOLD_CONVERSATION: 'active conversation' }
  return (
    <div className="px-5 py-3 border-b border-slate-100 bg-slate-50">
      <div className="flex items-center gap-2 flex-wrap mb-2">
        <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Numbers for this campaign only:</span>
        <span className="text-sm font-bold text-slate-900">{r.name}</span>
        {r.isTest && <TestBadge />}
        <span className="text-[10px] text-slate-400">· not the total of all campaigns{at ? ` · as of ${new Date(at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}` : ''}{state === 'refreshing' ? ' · refreshing…' : state === 'stale' ? ' · refresh failed, showing the last loaded numbers' : ''}</span>
      </div>

      <div className="text-[10px] font-bold uppercase text-slate-400 mb-1">Delivery</div>
      <div className="flex flex-wrap gap-2 mb-2">
        <Cell n={r.attempted} label="send attempts" hint="Emails the CRM tried to send (everything no longer queued)" />
        <Cell n={r.accepted} label="accepted by mail server" tone="blue" hint="The mail server accepted the message. This is NOT proof that it reached the inbox." />
        <Cell n={r.failed + r.bounced} label={`confirmed failures (${r.bounced} bounced, ${r.failed} failed)`} tone="red" hint="The address was rejected or the send failed. These addresses are never mailed again." />
        <Cell n={r.queued} label="queued — temporary delay" tone="amber" hint="Waiting: paused run or daily cap reached. Not a failure." />
        <Cell n={r.skipped} label="skipped on purpose" hint="Not sent: opted out, on hold, or an earlier email to that address failed" />
      </div>
      {r.failed + r.bounced === 0 && r.accepted > 0 && <div className="text-[10px] text-slate-500 mb-2">0 failures means no error came back at send time. It does not confirm inbox delivery — later bounces arrive in the sender's mailbox.</div>}
      {skips.length > 0 && <div className="text-[10px] text-slate-500 mb-2">Skipped because: {skips.map(s => `${SKIP_LABEL[s.reason] || s.reason} (${s.n})`).join(' · ')}</div>}

      <div className="text-[10px] font-bold uppercase text-slate-400 mb-1">Human responses <span className="font-normal normal-case">— a person did this</span></div>
      <div className="flex flex-wrap gap-2 mb-2">
        <Cell n={r.replies} label="replies found" tone="emerald" hint="A reply from the recipient was found in the sender's mailbox" />
        <Cell n={r.interested} label="pressed Interested" tone="emerald" hint="Confirmed on the button page (scanners cannot do this)" />
        <Cell n={r.notInterested} label="pressed Not Interested" hint="Confirmed on the button page" />
        <Cell n={r.uniqueClicks} label={`people clicked a link (${r.totalClicks} clicks)`} tone="amber" hint={`Scanner clicks already removed (${r.blockedClicks} blocked)`} />
      </div>

      <div className="text-[10px] font-bold uppercase text-slate-400 mb-1">Opens <span className="font-normal normal-case">— image loads, not confirmed reads</span></div>
      <div className="flex flex-wrap gap-2">
        <Cell n={r.uniqueOpens} label={`recipients with an open (${r.openRate}% of accepted)`} tone="indigo" hint="At least one image load that was not recognised as a scanner" />
        <Cell n={r.proxyOpens} label="loads via Gmail's image proxy" hint="Gmail fetches the image for the reader. Usually the person opening the mail — but it is a proxy, so it cannot prove a human read it." />
        <Cell n={r.directOpens} label={`direct loads (${r.directOpenLeads} recipients)`} hint="Loaded straight from a mail program — a stronger sign than a proxy load" />
        <Cell n={r.blockedOpens} label="scanner hits — not counted" hint="Recognised as security scanners / bots. Excluded from every number above." />
      </div>
      <div className="text-[10px] text-slate-500 mt-2">Human-confidence: <b>{r.humanSignals}</b> confirmed human signal{r.humanSignals === 1 ? '' : 's'} (replies + button presses + link clicks) against {r.uniqueOpens} open{r.uniqueOpens === 1 ? '' : 's'}. Treat opens as an estimate.</div>
    </div>
  )
}
