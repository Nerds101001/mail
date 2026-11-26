import { useState, useEffect, useRef } from 'react'
import { useCRM } from '../store'
import { PageHeader, Empty, Btn, Card, Modal, toast } from '../components/ui'
import { fmtDate, isSendable, sendBlockReason } from '../utils'
import CampaignReport, { TestBadge } from '../components/CampaignReport'

// Why a run is paused, and exactly what Resume will do — shown on every paused run.
function pauseInfo(sc) {
  const why = sc?.pause_reason || (sc?.cap_pause ? 'cap' : sc?.batch_pause ? 'batch' : 'manual')
  const n = sc?.pending_count || 0
  switch (why) {
    case 'cap':     return { icon: '🚫', why: 'Paused: the daily sending cap was reached (enforced by the server)', next: `The server continues the ${n} queued recipient(s) by itself 24 h after the pause. Resume becomes available then; it would do the same thing from this tab.` }
    case 'senders': return { icon: '🔌', why: 'Paused: every sender account had a problem (expired Gmail login or wrong password)', next: `Nothing was lost. Fix the account in Settings, then Resume sends the ${n} queued recipient(s) from this tab.` }
    case 'auth':    return { icon: '🔐', why: 'Paused: your CRM login expired during the run', next: `Nothing was lost. Resume sends the ${n} queued recipient(s) from this tab.` }
    case 'batch':   return { icon: '📦', why: 'Paused: the batch finished', next: `Resume sends the next batch of the ${n} queued recipient(s) from this tab.` }
    default:        return { icon: '⏸', why: 'Paused by hand (Pause button, or the tab was left)', next: `Resume sends the ${n} queued recipient(s) from this tab — keep it open.` }
  }
}
import {
  History, ChevronDown, ChevronRight, Send, Eye, MousePointer,
  AlertCircle, Trash2, Calendar, Clock, Pencil, Check, Pause, Play, Zap,
} from 'lucide-react'
import * as campaignRunner from '../campaignRunner'

const STATUS_COLOR = {
  PENDING:      'bg-yellow-100 text-yellow-700',
  pending:      'bg-yellow-100 text-yellow-700',
  sent:         'bg-blue-100 text-blue-700',
  SENT:         'bg-blue-100 text-blue-700',
  failed:       'bg-red-100 text-red-700',
  FAILED:       'bg-red-100 text-red-700',
  skipped:      'bg-slate-100 text-slate-500',
  SKIPPED:      'bg-slate-100 text-slate-500',
  opened:       'bg-emerald-100 text-emerald-700',
  clicked:      'bg-amber-100 text-amber-700',
  replied:      'bg-purple-100 text-purple-700',
  bounced:      'bg-red-100 text-red-600',
  BOUNCED:      'bg-red-100 text-red-600',
  unsubscribed: 'bg-slate-100 text-slate-400',
}

function parseBrowser(ua) {
  if (!ua || ua === '—') return '—'
  let os = 'Unknown'
  if (/Windows NT 1[01]/.test(ua))       os = 'Windows 10/11'
  else if (/Windows NT 6\.[13]/.test(ua)) os = 'Windows 7/8'
  else if (/Macintosh|Mac OS X/.test(ua)) os = 'macOS'
  else if (/iPhone/.test(ua))             os = 'iOS'
  else if (/iPad/.test(ua))               os = 'iPadOS'
  else if (/Android/.test(ua))            os = 'Android'
  else if (/Linux/.test(ua))              os = 'Linux'
  let br = 'Browser'
  if (/Edg\//.test(ua))             br = 'Edge'
  else if (/OPR\/|Opera/.test(ua))  br = 'Opera'
  else if (/Firefox\//.test(ua))    br = 'Firefox'
  else if (/Chrome\//.test(ua))     br = 'Chrome'
  else if (/Safari\//.test(ua))     br = 'Safari'
  return `${br} / ${os}`
}

// ── Edit Scheduled Campaign Modal ─────────────────────────────────────────────
function EditScheduledModal({ campaign, onClose, onSaved }) {
  const sc = campaign.schedule_config || {}
  const rc = sc.resume_config || {}
  const [name, setName]           = useState(campaign.name || '')
  const [schedTime, setSchedTime] = useState(() => {
    if (!campaign.scheduled_at) return ''
    const d   = new Date(parseInt(campaign.scheduled_at))
    const pad = n => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
  })
  const [variants, setVariants] = useState(() =>
    (campaign.variants || []).map(v => ({ ...v }))
  )
  const [usePersonalization, setUsePersonalization] = useState(rc.usePersonalization || false)
  const [attachmentText, setAttachmentText] = useState(rc.attachmentText || '')
  const [saving, setSaving] = useState(false)
  const authHdr = () => ({ Authorization: `Bearer ${localStorage.getItem('crm_token') || ''}` })

  async function save() {
    if (!schedTime) { toast('Pick a date/time', 'error'); return }
    const scheduledAt = new Date(schedTime).getTime()
    if (scheduledAt <= Date.now()) { toast('Time must be in the future', 'error'); return }
    setSaving(true)
    try {
      const updatedResumeConfig = {
        ...rc,
        variants,
        usePersonalization,
        attachmentText,
      }
      const res = await fetch(`/api/crm?type=campaigns&id=${campaign.id}`, {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json', ...authHdr() },
        body:    JSON.stringify({
          name,
          scheduled_at: scheduledAt,
          schedule_config: { ...sc, variants, resume_config: updatedResumeConfig },
          variants
        }),
      })
      if (!res.ok) throw new Error('Save failed')
      toast('Campaign updated ✓', 'success')
      onSaved({ ...campaign, name, scheduled_at: scheduledAt, variants })
    } catch(err) {
      toast('Could not save: ' + err.message, 'error')
    }
    setSaving(false)
  }

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4"
         onClick={onClose}>
      <div className="bg-white rounded-xl shadow-2xl max-w-2xl w-full max-h-[90vh] flex flex-col"
           onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <div className="flex items-center gap-2">
            <Calendar size={16} className="text-amber-500" />
            <h3 className="text-sm font-bold text-slate-900">Edit Scheduled Campaign</h3>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 text-xl leading-none">✕</button>
        </div>

        <div className="overflow-y-auto flex-1 p-5 space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Campaign Name</label>
              <input className="input w-full" value={name} onChange={e => setName(e.target.value)} />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Scheduled Date &amp; Time</label>
              <input type="datetime-local" className="input w-full" value={schedTime} onChange={e => setSchedTime(e.target.value)} />
            </div>
          </div>

          {variants.length > 0 && (
            <div>
              <p className="text-xs font-bold text-slate-500 uppercase tracking-widest mb-3">
                Email Variants ({variants.length})
              </p>
              <div className="space-y-4">
                {variants.map((v, vi) => (
                  <div key={vi} className="border border-slate-200 rounded-lg p-4 bg-slate-50">
                    <div className="flex items-center gap-2 mb-3">
                      <span className="w-5 h-5 flex items-center justify-center bg-amber-100 text-amber-700 rounded-full text-[10px] font-bold shrink-0">{vi+1}</span>
                      <span className="text-xs font-semibold text-slate-600">Variant {vi+1}</span>
                    </div>
                    <div className="space-y-2">
                      <div>
                        <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1 block">Subject</label>
                        <input
                          className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2 bg-white focus:outline-none focus:ring-2 focus:ring-amber-400/30"
                          value={v.subject || ''}
                          onChange={e => setVariants(vs => vs.map((x, i) => i === vi ? { ...x, subject: e.target.value } : x))}
                        />
                      </div>
                      <div>
                        <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1 block">Body</label>
                        <textarea
                          rows={6}
                          className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2 bg-white focus:outline-none focus:ring-2 focus:ring-amber-400/30 resize-y leading-relaxed"
                          value={v.body || ''}
                          onChange={e => setVariants(vs => vs.map((x, i) => i === vi ? { ...x, body: e.target.value } : x))}
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="border-t border-slate-200 pt-4 space-y-3">
            <p className="text-xs font-bold text-slate-500 uppercase tracking-widest">Additional Options</p>

            <div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={usePersonalization}
                  onChange={e => setUsePersonalization(e.target.checked)}
                  className="rounded"
                />
                <span className="text-sm text-slate-700">Enable lead notes in email body</span>
              </label>
              <p className="text-xs text-slate-500 mt-1 ml-6">Include personalized notes from each lead's profile</p>
            </div>

            <div>
              <label className="text-xs font-semibold text-slate-600 block mb-2">Attachment Info / Links</label>
              <textarea
                rows={3}
                placeholder="e.g., Download link or attachment information to append to email body"
                className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2 bg-white focus:outline-none focus:ring-2 focus:ring-amber-400/30 resize-y"
                value={attachmentText}
                onChange={e => setAttachmentText(e.target.value)}
              />
              <p className="text-xs text-slate-500 mt-1">This text will be appended to the end of each email</p>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-end gap-3 px-5 py-4 border-t border-slate-200 bg-slate-50 rounded-b-xl">
          <button onClick={onClose} className="px-4 py-2 text-sm text-slate-600 hover:text-slate-800 font-medium">Cancel</button>
          <Btn variant="primary" onClick={save} disabled={saving}>
            {saving ? '⏳ Saving...' : <><Check size={13}/> Save Changes</>}
          </Btn>
        </div>
      </div>
    </div>
  )
}

// ── Campaign row — defined outside to avoid Fast Refresh issues ───────────────
function CampaignRow({ c, isScheduled, isPaused, isInterrupted, expanded, detail, trackingData, onExpand, onEdit, onCancel, onDelete, onViewEmail, onResume, onRequeue, onCancelRetries, requeueing, runnerState }) {
  const scheduledDate = c.scheduled_at
    ? new Date(parseInt(c.scheduled_at)).toLocaleString('en-IN', { dateStyle:'medium', timeStyle:'short' })
    : null
  const isExpanded = expanded === c.id

  // Live runner stats for this campaign (if it's the one currently running)
  const isLive = runnerState?.status === 'RUNNING' && runnerState.campaignId === c.id
  const liveSent   = isLive ? runnerState.sent    : (c.total_sent    || 0)
  const liveFailed = isLive ? runnerState.failed  : (c.total_failed  || 0)
  const liveSkip   = isLive ? runnerState.skipped : (c.total_skipped || 0)

  // Resume button logic
  // Cap-paused (daily limit hit) → 24 h gate so limits actually reset
  // Batch-paused / manually paused → resume available immediately
  const capPause    = c.schedule_config?.cap_pause   || false
  const batchPause  = c.schedule_config?.batch_pause || false
  const pausedAt    = c.schedule_config?.paused_at
  const pendingCount = c.schedule_config?.pending_count || 0
  const resumeReady = capPause
    ? (pausedAt && Date.now() - pausedAt >= 24 * 60 * 60 * 1000)
    : true   // batch/manual pause → always resumable immediately
  const hoursLeft = (capPause && pausedAt)
    ? Math.max(0, Math.ceil((24 * 60 * 60 * 1000 - (Date.now() - pausedAt)) / (60 * 60 * 1000)))
    : 0

  return (
    <div className={`card overflow-hidden ${
      isInterrupted ? 'border-2 border-purple-300 bg-purple-50/40'
      : isScheduled && !isPaused ? 'border-2 border-amber-300 bg-amber-50/40'
      : isPaused ? 'border-2 border-orange-300 bg-orange-50/40'
      : ''
    }`}>
      {/* Header row */}
      <div
        className={`flex items-center gap-4 px-5 py-4 cursor-pointer transition-colors ${
          isInterrupted ? 'hover:bg-purple-50/80'
          : isScheduled && !isPaused ? 'hover:bg-amber-50/80'
          : isPaused ? 'hover:bg-orange-50/80'
          : 'hover:bg-slate-50'
        }`}
        onClick={() => onExpand(c.id)}
      >
        <div className="text-slate-400">
          {isExpanded ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-bold text-slate-900 truncate">{c.name}</p>
            {c.is_test && <TestBadge />}
            {isScheduled && c.status === 'SCHEDULED' && (
              <span className="flex items-center gap-1 text-[10px] font-bold bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full whitespace-nowrap">
                <Clock size={9}/> SCHEDULED
              </span>
            )}
            {c.status === 'RUNNING' && !isInterrupted && (
              <span className="flex items-center gap-1 text-[10px] font-bold bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full whitespace-nowrap animate-pulse">
                ▶ RUNNING {isLive && `· ${runnerState.progress}%`}
              </span>
            )}
            {isInterrupted && (
              <span className="flex items-center gap-1 text-[10px] font-bold bg-purple-100 text-purple-700 px-2 py-0.5 rounded-full whitespace-nowrap">
                <Zap size={9}/> INTERRUPTED
              </span>
            )}
            {isPaused && (
              <span className="flex items-center gap-1 text-[10px] font-bold bg-orange-100 text-orange-700 px-2 py-0.5 rounded-full whitespace-nowrap">
                <Pause size={9}/> {batchPause ? `BATCH DONE · ${pendingCount} queued` : `PAUSED · ${pendingCount} pending`}
              </span>
            )}
            {c.status === 'CANCELLED' && (
              <span className="text-[10px] font-bold bg-slate-100 text-slate-500 px-2 py-0.5 rounded-full">CANCELLED</span>
            )}
            {c.status === 'FAILED' && (
              <span className="text-[10px] font-bold bg-red-100 text-red-600 px-2 py-0.5 rounded-full">FAILED</span>
            )}
          </div>
          {isInterrupted ? (
            <p className="text-xs text-purple-700 font-medium mt-0.5">
              ⚡ Crashed or page refreshed · {c.total_sent || 0} sent · remaining leads queued in DB · {c.target} · {c.sender}
            </p>
          ) : isScheduled && !isPaused && scheduledDate ? (
            <p className="text-xs text-amber-700 font-medium mt-0.5">
              🕐 Runs at {scheduledDate} <b>on the server — no page needs to be open</b>
              {Array.isArray(c.schedule_config?.targetIds) ? ` · ${c.schedule_config.targetIds.length} approved recipients · ${c.schedule_config.mode === 'custom' ? 'custom copy stored' : `${(c.schedule_config.variants || []).length} variant(s) stored`}` : ' · older schedule: target rule "' + c.target + '", first batch only'}
              {' '}· Sender: {c.sender}
            </p>
          ) : isPaused ? (
            <p className="text-xs text-orange-700 font-medium mt-0.5">
              {pauseInfo(c.schedule_config).icon} {pauseInfo(c.schedule_config).why}
              {pausedAt ? ` · ${new Date(pausedAt).toLocaleString('en-IN', { dateStyle:'short', timeStyle:'short' })}` : ''}
              {' '}· {c.target} · {c.sender}
              <span className="block text-[11px] font-normal text-orange-600">{pauseInfo(c.schedule_config).next}</span>
            </p>
          ) : (
            <p className="text-xs text-slate-400">
              {fmtDate(new Date(parseInt(c.created_at)).toISOString())} · Target: {c.target} · Sender: {c.sender}
            </p>
          )}
        </div>

        {/* Action buttons */}
        <div className="flex items-center gap-1.5 shrink-0">
          {isInterrupted && (
            <Btn variant="primary" size="sm"
              onClick={e => { e.stopPropagation(); onResume(c) }}
              title="Resume from last checkpoint">
              <Play size={12}/> Resume
            </Btn>
          )}
          {isScheduled && c.status === 'SCHEDULED' && (
            <>
              <Btn variant="ghost" size="sm" onClick={e => { e.stopPropagation(); onEdit(c) }} title="Edit schedule time or content">
                <Pencil size={12}/> Edit
              </Btn>
              <button
                onClick={e => onCancel(c, e)}
                className="px-2 py-1 text-xs text-amber-600 hover:text-amber-700 hover:bg-amber-100 rounded-lg transition-colors font-medium"
              >
                ✕ Cancel
              </button>
            </>
          )}
          {isPaused && (
            <>
              {resumeReady ? (
                <Btn variant="primary" size="sm" onClick={e => { e.stopPropagation(); onResume(c) }} title="Resume sending pending leads">
                  <Play size={12}/> Resume
                </Btn>
              ) : (
                <span className="text-[10px] text-orange-600 bg-orange-100 px-2 py-1 rounded-lg font-medium" title="Available after daily limits reset (24 h)">
                  Limit reset in {hoursLeft}h
                </span>
              )}
            </>
          )}
          {!isScheduled && !isPaused && !isInterrupted && (
            <>
              <Btn variant="ghost" size="sm" onClick={e => { e.stopPropagation(); window.location.href = `/campaign?followup=${c.id}` }}
                title="Re-target zero-open leads">
                ↩ Follow Up
              </Btn>
              <Btn variant="ghost" size="sm"
                onClick={e => { e.stopPropagation(); onRequeue(c) }}
                disabled={requeueing === c.id}
                title="Find leads in this target group that were never sent to and re-queue them"
                className="text-violet-600 hover:text-violet-700 hover:bg-violet-50"
              >
                {requeueing === c.id ? '⏳' : '🔁'} {requeueing === c.id ? 'Requeueing…' : 'Requeue Unsent'}
              </Btn>
            </>
          )}
          <button onClick={e => onDelete(c, e)} title="Delete" className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors">
            <Trash2 size={14}/>
          </button>
        </div>

        {/* Stats */}
        {(!isScheduled || isPaused || c.status === 'RUNNING') && (
          <div className="flex items-center gap-4 text-sm shrink-0">
            <div className="flex items-center gap-1.5 text-blue-600">
              <Send size={13}/><span className="font-bold">{liveSent}</span><span className="text-slate-400 text-xs" title="Accepted by the mail server — not proof of inbox delivery">accepted</span>
            </div>
            <div className="flex items-center gap-1.5 text-red-500">
              <AlertCircle size={13}/><span className="font-bold">{liveFailed}</span><span className="text-slate-400 text-xs">failed</span>
            </div>
            {(liveSkip > 0 || isPaused) && (
              <div className="flex items-center gap-1.5 text-slate-400">
                <span className="font-bold">{liveSkip}</span><span className="text-xs">skipped</span>
              </div>
            )}
            {isPaused && pendingCount > 0 && (
              <div className="flex items-center gap-1.5 text-orange-500">
                <span className="font-bold">{pendingCount}</span><span className="text-xs">pending</span>
              </div>
            )}
            {isExpanded && detail && Object.keys(trackingData).length > 0 && (
              <>
                <div className="flex items-center gap-1.5 text-emerald-600">
                  <Eye size={13}/>
                  <span className="font-bold">{Object.values(trackingData).reduce((s, t) => s + (t.opens||0), 0)}</span>
                  <span className="text-slate-400 text-xs">opens</span>
                </div>
                <div className="flex items-center gap-1.5 text-amber-600">
                  <MousePointer size={13}/>
                  <span className="font-bold">{Object.values(trackingData).reduce((s, t) => s + (t.clicks||0), 0)}</span>
                  <span className="text-slate-400 text-xs">clicks</span>
                </div>
              </>
            )}
            {(!isExpanded || !detail || Object.keys(trackingData).length === 0) && !isPaused && (
              <>
                {c.stats?.opens  > 0 && <div className="flex items-center gap-1.5 text-emerald-600"><Eye size={13}/><span className="font-bold">{c.stats.opens}</span></div>}
                {c.stats?.clicks > 0 && <div className="flex items-center gap-1.5 text-amber-600"><MousePointer size={13}/><span className="font-bold">{c.stats.clicks}</span></div>}
              </>
            )}
          </div>
        )}

        {isScheduled && !isPaused && c.status !== 'RUNNING' && (
          <div className="text-xs text-slate-400 shrink-0">
            {c.variants?.length || 0} variant{c.variants?.length !== 1 ? 's' : ''}
          </div>
        )}
      </div>

      {/* Expanded detail */}
      {isExpanded && detail && (
        <div className="border-t border-slate-100">
          {/* This campaign's own numbers, named — never the aggregate of all campaigns */}
          {!isScheduled && <CampaignReport campaignId={c.id} refreshKey={`${c.total_sent}|${c.total_failed}|${c.status}`} />}

          {/* Failed emails waiting for their automatic next-day retry */}
          {(() => {
            const waiting = (detail.leads || []).filter(l => l.status === 'FAILED' && l.retry_at)
            if (!waiting.length) return null
            const first = Math.min(...waiting.map(l => parseInt(l.retry_at)))
            return (
              <div className="px-5 py-3 bg-sky-50 border-b border-sky-100 flex items-center justify-between gap-4">
                <div className="text-xs text-sky-800">
                  <span className="font-semibold">🔁 {waiting.length} failed email{waiting.length === 1 ? '' : 's'} will be retried automatically</span>
                  <span className="text-sky-600 ml-2">
                    — from {new Date(first).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}, never the same day, up to 3 tries.
                    Emails that may already have been delivered are never retried.
                  </span>
                </div>
                <button
                  onClick={e => { e.stopPropagation(); onCancelRetries(c) }}
                  className="shrink-0 px-4 py-1.5 bg-white border border-sky-300 text-sky-700 hover:bg-sky-100 text-xs font-semibold rounded-lg transition-colors"
                >
                  Cancel auto-retry
                </button>
              </div>
            )
          })()}

          {/* Requeue unsent banner — shown for non-paused, non-scheduled completed campaigns */}
          {!isScheduled && !isPaused && !isInterrupted && (
            <div className="px-5 py-3 bg-violet-50 border-b border-violet-100 flex items-center justify-between gap-4">
              <div className="text-xs text-violet-700">
                <span className="font-semibold">🔁 Requeue Unsent Leads</span>
                <span className="text-violet-500 ml-2">— Find leads in the "{c.target}" group that were never sent to and queue them for sending</span>
              </div>
              <button
                onClick={e => { e.stopPropagation(); onRequeue(c) }}
                disabled={requeueing === c.id}
                className="shrink-0 px-4 py-1.5 bg-violet-600 hover:bg-violet-700 disabled:opacity-50 text-white text-xs font-semibold rounded-lg transition-colors"
              >
                {requeueing === c.id ? '⏳ Requeueing…' : '🔁 Requeue Unsent'}
              </button>
            </div>
          )}

          {/* Brief + Variants summary */}
          {(detail.brief?.product || detail.variants?.length > 0) && (
            <div className="px-5 py-4 bg-slate-50 border-b border-slate-100 grid grid-cols-1 sm:grid-cols-2 gap-6">
              {detail.brief?.product && (
                <div>
                  <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-2">Campaign Brief</p>
                  <div className="space-y-1 text-xs text-slate-600">
                    {detail.brief.product      && <div><span className="font-semibold text-slate-700">Product:</span> {detail.brief.product}</div>}
                    {detail.brief.industries   && <div><span className="font-semibold text-slate-700">Industries:</span> {detail.brief.industries}</div>}
                    {detail.brief.problems     && <div><span className="font-semibold text-slate-700">Problems:</span> {detail.brief.problems}</div>}
                    {detail.brief.solutions    && <div><span className="font-semibold text-slate-700">Solutions:</span> {detail.brief.solutions}</div>}
                    {detail.brief.technologies && <div><span className="font-semibold text-slate-700">Tech/USP:</span> {detail.brief.technologies}</div>}
                  </div>
                </div>
              )}
              {detail.variants?.length > 0 && (
                <div>
                  <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-2">AI Variants Used ({detail.variants.length})</p>
                  <div className="space-y-1 max-h-32 overflow-y-auto">
                    {detail.variants.map((v, vi) => {
                      const used   = detail.leads?.filter(l => (l.variant_index??0) === vi).length || 0
                      const opens  = detail.leads?.filter(l => (l.variant_index??0) === vi).reduce((s,l)=>s+(trackingData[l.lead_id]?.opens||0),0) || 0
                      const clicks = detail.leads?.filter(l => (l.variant_index??0) === vi).reduce((s,l)=>s+(trackingData[l.lead_id]?.clicks||0),0) || 0
                      return (
                        <div key={vi} className="flex items-center gap-2 text-xs">
                          <span className="w-5 h-5 flex items-center justify-center bg-slate-200 rounded-full text-[10px] font-bold text-slate-600 shrink-0">{vi+1}</span>
                          <span className="text-slate-700 font-medium truncate flex-1" title={v.subject}>{v.subject}</span>
                          <span className="text-slate-400 shrink-0">{used} sent</span>
                          {opens  > 0 && <span className="text-blue-500 shrink-0">{opens} opens</span>}
                          {clicks > 0 && <span className="text-amber-500 shrink-0">{clicks} clicks</span>}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Lead detail — split SENT/FAILED rows from PENDING (queued) rows */}
          {(() => {
            const allLeads    = detail.leads || []
            const sentLeads   = allLeads.filter(l => l.status !== 'PENDING')
            const pendingLeads = allLeads.filter(l => l.status === 'PENDING')
            const noRows      = allLeads.length === 0

            // Human-readable labels for each status value
            const STATUS_LABEL = {
              SENT: 'sent', FAILED: 'failed', BOUNCED: 'bounced',
              SKIPPED: 'skipped', PENDING: 'queued', QUEUED: 'sending now',
              sent: 'sent', failed: 'failed', bounced: 'bounced',
              skipped: 'skipped', pending: 'queued',
            }

            return (
              <>
                {/* Empty state */}
                {noRows && (c.status === 'SCHEDULED' || c.status === 'RUNNING' || c.status === 'CANCELLED') && (
                  <div className="px-5 py-4">
                    <p className="text-xs text-slate-500 text-center py-2">
                      {c.status === 'RUNNING'
                        ? 'Preparing to send — leads will appear here shortly…'
                        : 'No leads sent yet — campaign will execute at the scheduled time.'}
                    </p>
                  </div>
                )}

                {/* Combined table: sent rows first, then pending/queued rows */}
                {(sentLeads.length > 0 || pendingLeads.length > 0) && (
                  <>
                    {/* Summary counts */}
                    {sentLeads.length > 0 && pendingLeads.length > 0 && (
                      <div className="mx-5 mt-4 mb-1 flex items-center gap-3 text-xs flex-wrap">
                        <span className="font-semibold text-blue-600">✉ {sentLeads.length} sent</span>
                        <span className="text-slate-300">·</span>
                        <span className="font-semibold text-yellow-600">⏳ {pendingLeads.length} queued (not yet sent)</span>
                        <span className="text-slate-400 text-[10px]">— queued leads will not be re-sent to already-sent contacts</span>
                      </div>
                    )}

                    <div className="overflow-x-auto">
                    <table className="w-full text-xs min-w-[700px]">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200">
                          {['Name','Email','Company','Status','Variant #','Subject','Sent At',''].map(h => (
                            <th key={h} className="px-4 py-2 text-left font-bold text-slate-500 uppercase tracking-wide">{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {/* ── Sent / failed / bounced rows ── */}
                        {sentLeads.map((l, i) => {
                          const td     = trackingData[l.lead_id]
                          const status = td?.clicks > 0 ? { key:'clicked', label:`clicked ${td.clicks}×` }
                                       : td?.opens  > 0 ? { key:'opened',  label:`opened ${td.opens}×`  }
                                       : { key: l.status, label: STATUS_LABEL[l.status] || l.status?.toLowerCase() || '?' }
                          const varNum = (l.variant_index ?? 0) + 1
                          const sentTime = l.sent_at
                            ? new Date(parseInt(l.sent_at)).toLocaleString('en-IN', { dateStyle:'short', timeStyle:'short' })
                            : '—'
                          return (
                            <tr key={`s${i}`} className="border-b border-slate-100 hover:bg-slate-50">
                              <td className="px-4 py-2 font-semibold text-slate-800">{l.lead_name||'—'}</td>
                              <td className="px-4 py-2 text-slate-500 font-mono text-[11px]">{l.lead_email||'—'}</td>
                              <td className="px-4 py-2 text-slate-600">{l.lead_company||'—'}</td>
                              <td className="px-4 py-2">
                                <div className="flex flex-col gap-1">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className={`badge text-[10px] ${STATUS_COLOR[status.key] || 'bg-slate-100 text-slate-600'}`}>{status.label}</span>
                                    {td && (td.opens > 0 || td.clicks > 0) && (
                                      <div className="flex items-center gap-1 text-[10px] text-slate-400">
                                        {td.opens  > 0 && <span className="flex items-center gap-0.5"><Eye size={9}/>{td.opens}</span>}
                                        {td.clicks > 0 && <span className="flex items-center gap-0.5"><MousePointer size={9}/>{td.clicks}</span>}
                                      </div>
                                    )}
                                  </div>
                                  {['FAILED','BOUNCED','SKIPPED','failed','bounced'].includes(l.status) && l.failure_reason && (
                                    <span className="text-[10px] text-red-500 italic" title={l.failure_reason}>
                                      ⚠ {l.failure_reason.length > 50 ? l.failure_reason.slice(0,50)+'…' : l.failure_reason}
                                    </span>
                                  )}
                                  {l.status === 'FAILED' && l.retry_at && (
                                    <span className="text-[10px] text-sky-600">
                                      ↻ retry {new Date(parseInt(l.retry_at)).toLocaleString('en-IN', { dateStyle:'short', timeStyle:'short' })} · after try {l.attempts || 1}
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="px-4 py-2 text-center">
                                <span className="w-5 h-5 inline-flex items-center justify-center bg-emerald-100 text-emerald-700 rounded-full text-[10px] font-bold">{varNum}</span>
                              </td>
                              <td className="px-4 py-2 text-slate-500 max-w-[200px] truncate" title={l.subject||''}>{l.subject||'—'}</td>
                              <td className="px-4 py-2 text-slate-400 whitespace-nowrap">{sentTime}</td>
                              <td className="px-4 py-2">
                                <button onClick={() => onViewEmail(l)} className="text-blue-600 hover:text-blue-700 text-xs font-medium flex items-center gap-1">
                                  <Eye size={12}/> View
                                </button>
                              </td>
                            </tr>
                          )
                        })}

                        {/* ── Divider between sent and queued ── */}
                        {sentLeads.length > 0 && pendingLeads.length > 0 && (
                          <tr>
                            <td colSpan={8} className="px-4 py-2 bg-yellow-50 border-y border-yellow-200">
                              <span className="text-yellow-700 font-semibold text-[11px]">⏳ {pendingLeads.length} leads queued below — will be sent on Resume (not re-sent to the {sentLeads.length} above)</span>
                            </td>
                          </tr>
                        )}

                        {/* ── Pending / queued rows ── */}
                        {pendingLeads.map((l, i) => (
                          <tr key={`p${i}`} className="border-b border-yellow-100 bg-yellow-50/40 hover:bg-yellow-50">
                            <td className="px-4 py-2 font-semibold text-slate-700">{l.lead_name||'—'}</td>
                            <td className="px-4 py-2 text-slate-500 font-mono text-[11px]">{l.lead_email||'—'}</td>
                            <td className="px-4 py-2 text-slate-600">{l.lead_company||'—'}</td>
                            <td className="px-4 py-2">
                              <span className="badge text-[10px] bg-yellow-100 text-yellow-700">⏳ queued</span>
                            </td>
                            <td className="px-4 py-2 text-slate-300 text-center">—</td>
                            <td className="px-4 py-2 text-slate-300">—</td>
                            <td className="px-4 py-2 text-slate-300">—</td>
                            <td className="px-4 py-2 text-slate-300">—</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    </div>
                  </>
                )}
              </>
            )
          })()}
        </div>
      )}
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────

export default function CampaignHistory() {
  const { viewAs, leads, profiles } = useCRM()
  const [campaigns, setCampaigns]         = useState([])
  const [loading, setLoading]             = useState(true)
  const [expanded, setExpanded]           = useState(null)
  const [detail, setDetail]               = useState(null)
  const [trackingData, setTrackingData]   = useState({})
  const [viewingEmail, setViewingEmail]   = useState(null)
  const [modalEvents, setModalEvents]     = useState([])
  const [modalEventsLoading, setModalEventsLoading] = useState(false)
  const [modalTab, setModalTab]           = useState('body')
  const [editingCamp, setEditingCamp]     = useState(null)
  const [runnerState, setRunnerState]     = useState(campaignRunner.getState())
  const [resuming, setResuming]           = useState(null) // campaignId being resumed
  // "Show me exactly who, then let me confirm" — used before Resume and Requeue. Resolves true/false.
  const [listAsk, setListAsk]             = useState(null)
  const askList = (opts) => new Promise(resolve => setListAsk({ ...opts, resolve }))
  const answerList = (ok) => { if (listAsk) { listAsk.resolve(ok); setListAsk(null) } }
  const [requeueing, setRequeueing]       = useState(null) // campaignId being requeued

  // Refs for safe async callbacks
  const mountedRef = useRef(true)
  const loadRef    = useRef(null)
  useEffect(() => () => { mountedRef.current = false }, [])

  const authHeader = () => ({ Authorization: `Bearer ${localStorage.getItem('crm_token') || ''}` })
  const vaParam    = () => viewAs ? `&viewAs=${encodeURIComponent(viewAs)}` : ''

  useEffect(() => { load() }, [viewAs]) // eslint-disable-line

  // Keep loadRef pointing at the latest load (captures current viewAs/vaParam)
  useEffect(() => { loadRef.current = load })

  // Subscribe to runner for live progress
  useEffect(() => campaignRunner.subscribe(s => {
    setRunnerState(s)
    // When runner finishes, reload to get final stats from DB
    if (s.status === 'DONE' || s.status === 'PAUSED') {
      setTimeout(() => loadRef.current?.(), 1500)
    }
  }), []) // eslint-disable-line

  // Hobby plan has no per-minute cron — trigger runner client-side instead.
  useEffect(() => {
    const dueNow = campaigns.filter(c => c.status === 'SCHEDULED' && parseInt(c.scheduled_at) <= Date.now())
    if (dueNow.length > 0) {
      fetch('/api/run-scheduled', { method: 'POST', headers: authHeader() })
        .then(() => load())
        .catch(() => {})
    }
  }, [campaigns]) // eslint-disable-line

  useEffect(() => {
    const hasScheduled = campaigns.some(c => c.status === 'SCHEDULED')
    if (!hasScheduled) return
    const timer = setInterval(() => load(), 30000)
    return () => clearInterval(timer)
  }, [campaigns]) // eslint-disable-line

  async function load() {
    setLoading(true)
    try {
      const res = await fetch(`/api/crm?type=campaigns${vaParam()}`, { headers: authHeader() })
      if (res.ok) setCampaigns(await res.json())
    } catch(e) { toast('Could not load history', 'error') }
    setLoading(false)
  }

  async function expand(id) {
    if (expanded === id) { setExpanded(null); setDetail(null); setTrackingData({}); return }
    setExpanded(id)
    try {
      const res = await fetch(`/api/crm?type=campaigns&id=${id}${vaParam()}`, { headers: authHeader() })
      if (res.ok) {
        const d = await res.json()
        setDetail(d)
        if (d.leads?.length > 0) {
          const ids = d.leads.map(l => l.lead_id).filter(Boolean).join(',')
          if (ids) {
            try {
              const tr = await fetch(`/api/ops?type=tracking&ids=${ids}&campaignId=${id}`)
              setTrackingData(tr.ok ? await tr.json() : {})
            } catch { setTrackingData({}) }
          }
        }
      }
    } catch(e) { console.error('Failed to load campaign details:', e) }
  }

  // Stop the automatic next-day retries of this campaign's failed emails (they stay FAILED)
  async function cancelRetries(c) {
    if (!confirm('Stop the automatic retries for this campaign?\n\nThe failed emails stay as FAILED and will not be sent again by the system.')) return
    try {
      const res = await fetch(`/api/crm?type=campaigns&id=${c.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', ...authHeader() },
        body: JSON.stringify({ cancel_retries: true }),
      })
      if (!res.ok) throw new Error('failed')
      const d = await res.json()
      setDetail(prev => prev && prev.id === c.id ? { ...prev, leads: (prev.leads || []).map(l => ({ ...l, retry_at: null })) } : prev)
      toast(`Auto-retry cancelled (${d.cancelled ?? 0} email${d.cancelled === 1 ? '' : 's'})`, 'success')
    } catch { toast('Could not cancel the retries', 'error') }
  }

  async function deleteCampaign(c, e) {
    e.stopPropagation()
    const msg = c.status === 'SCHEDULED'
      ? `Delete scheduled campaign "${c.name}"?`
      : `Delete "${c.name}"?\n\nThis removes the campaign and all send history. Cannot be undone.`
    if (!confirm(msg)) return
    try {
      const res = await fetch(`/api/crm?type=campaigns&id=${c.id}`, { method: 'DELETE', headers: authHeader() })
      if (!res.ok) throw new Error('Delete failed')
      setCampaigns(prev => prev.filter(x => x.id !== c.id))
      if (expanded === c.id) { setExpanded(null); setDetail(null) }
      toast(`"${c.name}" deleted`, 'success')
    } catch(e) { toast('Could not delete campaign', 'error') }
  }

  // Resume never starts on the click: first the exact list of remaining unsent recipients is shown.
  async function resumeCampaign(c) {
    if (runnerState.status === 'RUNNING') { toast('A campaign is already running — wait for it to finish or pause it first', 'error'); return }
    let pending
    try {
      const r = await fetch(`/api/crm?type=campaigns&id=${c.id}&pending=true${vaParam()}`, { headers: authHeader() })
      if (!r.ok) throw new Error(`the server answered ${r.status}`)
      pending = (await r.json()).pending_leads || []
    } catch (e) { toast('Could not load the remaining recipients — not resuming: ' + e.message, 'error'); return }
    if (!pending.length) { toast('No unsent recipients are left in this campaign — nothing to resume', 'info'); return }
    const byId = new Map(leads.map(l => [String(l.id), l]))
    const rows = pending.map(p => { const l = byId.get(String(p.lead_id)); const block = l ? sendBlockReason(l) : null
      return { email: p.lead_email, name: p.lead_name, extra: p.lead_company, warn: block ? `will be skipped — ${block.label}` : '' } })
    const info = c.status === 'PAUSED' ? pauseInfo(c.schedule_config) : { icon: '⚡', why: 'Interrupted: the tab that was sending it was closed or reloaded', next: '' }
    const ok = await askList({
      title: `Resume "${c.name}"?`,
      intro: `${info.icon} ${info.why}. So far: ${c.total_sent || 0} accepted, ${c.total_failed || 0} failed. Resume sends the SAME email to the ${rows.length} recipient(s) below, from this tab (keep it open). Nobody who already got it is mailed again; the daily cap and all do-not-mail rules still apply.`,
      rows, confirmLabel: `Resume — send to ${rows.filter(r => !r.warn).length} recipient(s)`,
    })
    if (!ok) return
    return doResumeCampaign(c)
  }

  async function doResumeCampaign(c) {
    if (runnerState.status === 'RUNNING') {
      toast('A campaign is already running — wait for it to finish or pause it first', 'error')
      return
    }
    const originalStatus = c.status  // 'PAUSED' or 'RUNNING' (interrupted)
    setResuming(c.id)
    setCampaigns(prev => prev.map(x => x.id === c.id ? { ...x, status: 'RUNNING' } : x))
    toast(`▶ Resuming "${c.name}"…`, 'info')
    try {
      // Pass active profiles as fallback — used when campaign's schedule_config was cleared
      // (e.g. old campaigns completed before the new architecture stored resume_config)
      const fallbackProfiles = profiles.filter(p => p.active)
      await campaignRunner.resume(c, localStorage.getItem('crm_token') || '', fallbackProfiles)
    } catch(e) {
      if (mountedRef.current) {
        toast('Resume failed: ' + e.message, 'error')
        setCampaigns(prev => prev.map(x => x.id === c.id ? { ...x, status: originalStatus } : x))
      }
    }
    if (mountedRef.current) setResuming(null)
  }

  // ── Requeue unsent leads ──────────────────────────────────────────────────
  // For COMPLETED campaigns that only sent a subset (e.g. batch limit was hit
  // before the new batch-pause architecture). Figures out which leads in the
  // original target group were NEVER added to campaign_leads and re-queues them.
  async function requeueUnsent(c) {
    if (runnerState.status === 'RUNNING') {
      toast('A campaign is already running — finish or pause it first', 'error')
      return
    }

    const sc = c.schedule_config || {}
    const rc = sc.resume_config  || {}
    const token = localStorage.getItem('crm_token') || ''

    setRequeueing(c.id)
    try {
      // 1. Fetch lead IDs already in this campaign (any status)
      const res = await fetch(`/api/crm?type=campaigns&id=${c.id}&all_lead_ids=true`, {
        headers: authHeader(),
      })
      if (!res.ok) throw new Error('Could not fetch existing lead IDs')
      const { lead_ids: alreadyQueued } = await res.json()
      const alreadySet = new Set(alreadyQueued || [])

      // 2. Build the pool — same target group as the original campaign
      //    c.target stores the TYPE ('valid','group','category','tag','all','hot','followup')
      //    For group/category/tag we also need the actual filter VALUE.
      //    Check saved cfg first; if missing (old campaign), derive it from the
      //    already-sent leads by looking them up in the local CRM leads array.
      const tgt = c.target || 'valid'
      let filterVal = rc.cfg?.filterVal || ''

      if (!filterVal && (tgt === 'group' || tgt === 'category' || tgt === 'tag')) {
        // Derive the filter value from the leads that were already sent
        const sentCrmLeads = leads.filter(l => alreadySet.has(String(l.id)))
        if (sentCrmLeads.length > 0) {
          const sample = sentCrmLeads[0]
          if (tgt === 'group')    filterVal = sample.group    || ''
          if (tgt === 'category') filterVal = sample.category || ''
          if (tgt === 'tag')      filterVal = (sample.tags || [])[0] || ''
        }
      }

      let pool = []
      if (tgt === 'all')           pool = leads.slice()
      else if (tgt === 'valid')    pool = leads.filter(l => l.status === 'VALID')
      else if (tgt === 'followup') pool = leads.filter(l => l.status === 'FOLLOW-UP')
      else if (tgt === 'hot')      pool = leads.filter(l => l.pipelineStage === 'HOT' || l.opens >= 2 || l.clicks >= 1)
      else if (tgt === 'group')    pool = filterVal
        ? leads.filter(l => (l.group||'').toLowerCase() === filterVal.toLowerCase())
        : leads.filter(l => alreadySet.has(String(l.id))) // fallback: use only already-known set
      else if (tgt === 'category') pool = filterVal
        ? leads.filter(l => (l.category||'').toLowerCase() === filterVal.toLowerCase())
        : leads.filter(l => alreadySet.has(String(l.id)))
      else if (tgt === 'tag')      pool = filterVal
        ? leads.filter(l => (l.tags||[]).some(t => t.toLowerCase() === filterVal.toLowerCase()))
        : leads.filter(l => alreadySet.has(String(l.id)))
      else pool = leads.slice() // unknown target type — use all leads

      // 3. Filter to only those not yet in campaign_leads (excludes the 30 already sent) — and never
      //    anyone who must not be mailed (deleted / bad address / unsubscribed / not interested)
      const unsent = pool.filter(l => !alreadySet.has(String(l.id)) && isSendable(l))

      if (!unsent.length) {
        const poolDesc = filterVal ? `"${filterVal}" (${tgt})` : tgt
        toast(`All ${pool.length} leads in the ${poolDesc} group are already queued or sent — nothing to requeue`, 'info')
        setRequeueing(null)
        return
      }

      const groupLabel = filterVal ? `"${filterVal}"` : tgt
      if (!(await askList({
        title: `Requeue unsent leads into "${c.name}"?`,
        intro: `These ${unsent.length} lead(s) match the campaign's audience (${groupLabel}) and were never queued for it. Requeue ADDS them to the campaign and sets it to PAUSED — nothing is sent yet. Pressing Resume afterwards sends them the campaign's email. The ${alreadySet.size} lead(s) already in the campaign are not touched.`,
        rows: unsent.map(l => ({ email: l.email, name: l.name, extra: l.group || 'Default', warn: '' })),
        confirmLabel: `Requeue ${unsent.length} lead(s) (does not send yet)`,
      }))) {
        setRequeueing(null)
        return
      }

      // 4. Insert them as PENDING in campaign_leads
      const pendingRows = unsent.map(l => ({
        id: l.id, name: l.name || '', email: l.email || '', company: l.company || '',
        status: 'PENDING', subject: '', body: '', variantIndex: 0, sentAt: null,
      }))

      // Send in batches of 100 to stay within request limits
      for (let i = 0; i < pendingRows.length; i += 100) {
        const batch = pendingRows.slice(i, i + 100)
        const r = await fetch('/api/campaigns', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ id: c.id, leads_only: true, leads: batch }),
        })
        if (!r.ok) throw new Error(`Insert batch failed (${r.status})`)
      }

      // 5. Mark campaign as PAUSED (and save pending_count so the UI shows correctly)
      // If resume_config is missing (old campaign), build a minimal one from what we know
      const activeProfiles = profiles.filter(p => p.active)
      const builtResumeConfig = rc.senderProfiles?.length ? rc : {
        ...rc,
        // Fallback: use current active profiles + campaign's saved variants
        senderProfiles: activeProfiles,
        variants:       c.variants || [],
        mode:           'ai',
        cfg:            { rate: 2 },
        senderName:     c.sender || '',
        replyTo:        '',
      }

      const patchBody = {
        status: 'PAUSED',
        schedule_config: {
          ...sc,
          paused_at:     Date.now(),
          pending_count: unsent.length,
          batch_pause:   false,
          cap_pause:     false,
          resume_config: builtResumeConfig,
        },
      }

      // If no resume_config (old campaign before the architecture change), warn but still patch
      if (!rc.senderProfiles?.length) {
        if (activeProfiles.length) {
          toast(`ℹ No saved sender config — will use your ${activeProfiles.length} active profile(s). Check sender name after resuming.`, 'info')
        } else {
          toast(`⚠ ${unsent.length} leads requeued but no active sender profiles found. Add senders in Settings first.`, 'warn')
        }
      }

      await fetch(`/api/crm?type=campaigns&id=${c.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(patchBody),
      })

      // Reload campaign list to reflect PAUSED status
      setCampaigns(prev => prev.map(x => x.id === c.id ? {
        ...x,
        status: 'PAUSED',
        schedule_config: { ...sc, paused_at: Date.now(), pending_count: unsent.length, batch_pause: false, cap_pause: false, resume_config: builtResumeConfig },
      } : x))

      toast(`✅ ${unsent.length} leads requeued — campaign is now PAUSED. Click Resume to send.`, 'success')
    } catch(e) {
      toast('Requeue failed: ' + e.message, 'error')
    }
    if (mountedRef.current) setRequeueing(null)
  }

  async function cancelSchedule(c, e) {
    e.stopPropagation()
    if (!confirm(`Cancel "${c.name}"? The record will be kept but it will not run.`)) return
    try {
      const res = await fetch(`/api/crm?type=campaigns&id=${c.id}`, {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json', ...authHeader() },
        body:    JSON.stringify({ status: 'CANCELLED' }),
      })
      if (!res.ok) throw new Error('PATCH failed')
      setCampaigns(prev => prev.map(x => x.id === c.id ? { ...x, status: 'CANCELLED' } : x))
      toast(`"${c.name}" cancelled`, 'info')
    } catch(e) { toast('Could not cancel: ' + e.message, 'error') }
  }

  async function openEmailModal(l) {
    setViewingEmail(l)
    setModalEvents([])
    setModalTab('body')
    setModalEventsLoading(true)
    try {
      const res = await fetch(`/api/ops?type=events&leadId=${l.lead_id}${expanded ? `&campaignId=${expanded}` : ''}`)
      if (res.ok) { const d = await res.json(); setModalEvents(d.events || []) }
    } catch(e) {}
    setModalEventsLoading(false)
  }

  // A campaign is "actively running" only if the in-memory runner holds it.
  // Any RUNNING campaign NOT held by the runner was interrupted (crash / page refresh).
  const activelyRunningId = runnerState.status === 'RUNNING' ? runnerState.campaignId : null
  const scheduledCamps    = campaigns.filter(c => c.status === 'SCHEDULED' || (c.status === 'RUNNING' && c.id === activelyRunningId))
  const interruptedCamps  = campaigns.filter(c => c.status === 'RUNNING' && c.id !== activelyRunningId)
  const pausedCamps       = campaigns.filter(c => c.status === 'PAUSED')
  const completedCamps    = campaigns.filter(c => !['SCHEDULED','RUNNING','PAUSED'].includes(c.status))

  return (
    <div>
      <PageHeader title="Campaign History" subtitle="All past and scheduled campaign runs">
        <Btn variant="secondary" size="sm" onClick={async () => {
          try {
            const r = await fetch('/api/check-bounces', { method: 'POST' });
            const d = await r.json();
            if (d.ok) { toast(`Scanned ${d.scanned} bounce emails — ${d.bounced} lead(s) marked BOUNCED`, d.bounced > 0 ? 'success' : 'info'); load(); }
            else toast(d.reason || 'Bounce check failed', 'error');
          } catch(e) { toast('Bounce check failed: ' + e.message, 'error'); }
        }}>📪 Check Bounces</Btn>
        <Btn variant="secondary" size="sm" onClick={load}>↻ Refresh</Btn>
      </PageHeader>

      {loading ? (
        <div className="card p-16 text-center text-sm text-slate-400">Loading...</div>
      ) : campaigns.length === 0 ? (
        <div className="card p-16">
          <Empty icon={History} title="No campaigns yet" sub="Run your first campaign to see history here" />
        </div>
      ) : (
        <div className="space-y-6">

          {/* Scheduled / Running campaigns */}
          {scheduledCamps.length > 0 && (
            <div>
              <div className="flex items-center gap-2 mb-3">
                <Calendar size={15} className="text-amber-500" />
                <h2 className="text-sm font-bold text-amber-700 uppercase tracking-wide">Scheduled / Running</h2>
                <span className="text-xs bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full font-semibold">{scheduledCamps.length}</span>
              </div>
              <div className="space-y-3">
                {scheduledCamps.map(c => (
                  <CampaignRow
                    key={c.id} c={c} isScheduled={true} isPaused={false}
                    expanded={expanded} detail={expanded === c.id ? detail : null} trackingData={trackingData}
                    onExpand={expand} onEdit={setEditingCamp} onCancel={cancelSchedule}
                    onDelete={deleteCampaign} onViewEmail={openEmailModal}
                    onResume={resumeCampaign} onRequeue={requeueUnsent} onCancelRetries={cancelRetries} requeueing={requeueing} runnerState={runnerState}
                  />
                ))}
              </div>
            </div>
          )}

          {/* Interrupted campaigns (crashed / page-refreshed mid-run) */}
          {interruptedCamps.length > 0 && (
            <div>
              <div className="flex items-center gap-2 mb-3">
                <Zap size={15} className="text-purple-500" />
                <h2 className="text-sm font-bold text-purple-700 uppercase tracking-wide">Interrupted</h2>
                <span className="text-xs bg-purple-100 text-purple-700 px-2 py-0.5 rounded-full font-semibold">{interruptedCamps.length}</span>
                <span className="text-[10px] text-purple-500 ml-1">— Stopped by a crash or page refresh · Resume to continue from last checkpoint</span>
              </div>
              <div className="space-y-3">
                {interruptedCamps.map(c => (
                  <CampaignRow
                    key={c.id} c={c} isScheduled={false} isPaused={false} isInterrupted={true}
                    expanded={expanded} detail={expanded === c.id ? detail : null} trackingData={trackingData}
                    onExpand={expand} onEdit={setEditingCamp} onCancel={cancelSchedule}
                    onDelete={deleteCampaign} onViewEmail={openEmailModal}
                    onResume={resumeCampaign} onRequeue={requeueUnsent} onCancelRetries={cancelRetries} requeueing={requeueing} runnerState={runnerState}
                  />
                ))}
              </div>
            </div>
          )}

          {/* Paused campaigns */}
          {pausedCamps.length > 0 && (
            <div>
              <div className="flex items-center gap-2 mb-3">
                <Pause size={15} className="text-orange-500" />
                <h2 className="text-sm font-bold text-orange-700 uppercase tracking-wide">Paused</h2>
                <span className="text-xs bg-orange-100 text-orange-700 px-2 py-0.5 rounded-full font-semibold">{pausedCamps.length}</span>
                <span className="text-[10px] text-orange-500 ml-1">— Cap-paused campaigns resume after 24 h · Manually paused resume immediately</span>
              </div>
              <div className="space-y-3">
                {pausedCamps.map(c => (
                  <CampaignRow
                    key={c.id} c={c} isScheduled={false} isPaused={true}
                    expanded={expanded} detail={expanded === c.id ? detail : null} trackingData={trackingData}
                    onExpand={expand} onEdit={setEditingCamp} onCancel={cancelSchedule}
                    onDelete={deleteCampaign} onViewEmail={openEmailModal}
                    onResume={resumeCampaign} onRequeue={requeueUnsent} onCancelRetries={cancelRetries} requeueing={requeueing} runnerState={runnerState}
                  />
                ))}
              </div>
            </div>
          )}

          {/* Completed campaigns */}
          {completedCamps.length > 0 && (
            <div>
              {(scheduledCamps.length > 0 || pausedCamps.length > 0) && (
                <div className="flex items-center gap-2 mb-3">
                  <History size={15} className="text-slate-400" />
                  <h2 className="text-sm font-bold text-slate-500 uppercase tracking-wide">Completed</h2>
                </div>
              )}
              <div className="space-y-3">
                {completedCamps.map(c => (
                  <CampaignRow
                    key={c.id} c={c} isScheduled={false} isPaused={false}
                    expanded={expanded} detail={expanded === c.id ? detail : null} trackingData={trackingData}
                    onExpand={expand} onEdit={setEditingCamp} onCancel={cancelSchedule}
                    onDelete={deleteCampaign} onViewEmail={openEmailModal}
                    onResume={resumeCampaign} onRequeue={requeueUnsent} onCancelRetries={cancelRetries} requeueing={requeueing} runnerState={runnerState}
                  />
                ))}
              </div>
            </div>
          )}

        </div>
      )}

      {/* Edit scheduled campaign modal */}
      {editingCamp && (
        <EditScheduledModal
          campaign={editingCamp}
          onClose={() => setEditingCamp(null)}
          onSaved={updated => {
            setCampaigns(prev => prev.map(x => x.id === updated.id ? { ...x, ...updated } : x))
            setEditingCamp(null)
          }}
        />
      )}

      {/* Exact-recipient confirmation (Resume / Requeue) */}
      <Modal open={!!listAsk} onClose={() => answerList(false)} title={listAsk?.title || ''} width="max-w-2xl">
        {listAsk && (<>
          <p className="text-sm text-slate-700 mb-3">{listAsk.intro}</p>
          <div className="border border-slate-200 rounded-lg max-h-[45vh] overflow-y-auto">
            <table className="w-full text-xs">
              <thead><tr className="bg-slate-50 border-b border-slate-200 sticky top-0"><th className="px-3 py-2 text-left">#</th><th className="px-3 py-2 text-left">Email</th><th className="px-3 py-2 text-left">Name</th><th className="px-3 py-2 text-left">Company / group</th><th className="px-3 py-2 text-left"></th></tr></thead>
              <tbody>{listAsk.rows.map((r, i) => (
                <tr key={i} className={`border-b border-slate-100 ${r.warn ? 'bg-red-50/60' : ''}`}><td className="px-3 py-1.5 text-slate-400">{i + 1}</td><td className="px-3 py-1.5 font-mono">{r.email}</td><td className="px-3 py-1.5">{r.name || '—'}</td><td className="px-3 py-1.5 text-slate-500">{r.extra || '—'}</td><td className="px-3 py-1.5 text-red-600">{r.warn}</td></tr>
              ))}</tbody>
            </table>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <Btn variant="secondary" onClick={() => answerList(false)}>Cancel — do nothing</Btn>
            <Btn variant="primary" onClick={() => answerList(true)}>{listAsk.confirmLabel}</Btn>
          </div>
        </>)}
      </Modal>

      {/* Email Detail Modal */}
      {viewingEmail && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4"
             onClick={() => setViewingEmail(null)}>
          <div className="bg-white rounded-xl shadow-2xl max-w-2xl w-full max-h-[85vh] flex flex-col"
               onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
              <div>
                <h3 className="text-sm font-bold text-slate-900">{viewingEmail.lead_name}</h3>
                <p className="text-xs text-slate-500 font-mono">{viewingEmail.lead_email}</p>
              </div>
              <div className="flex items-center gap-4">
                {(trackingData[viewingEmail.lead_id]?.opens > 0 || trackingData[viewingEmail.lead_id]?.clicks > 0) && (
                  <div className="flex gap-2 text-xs">
                    <span className="flex items-center gap-1 bg-blue-50 text-blue-700 px-2 py-1 rounded-lg">
                      <Eye size={11}/>{trackingData[viewingEmail.lead_id]?.opens||0} opens
                    </span>
                    <span className="flex items-center gap-1 bg-amber-50 text-amber-700 px-2 py-1 rounded-lg">
                      <MousePointer size={11}/>{trackingData[viewingEmail.lead_id]?.clicks||0} clicks
                    </span>
                  </div>
                )}
                <button onClick={() => setViewingEmail(null)} className="text-slate-400 hover:text-slate-600 text-xl leading-none">✕</button>
              </div>
            </div>

            <div className="flex border-b border-slate-200 px-5">
              {['body','events'].map(t => (
                <button key={t} onClick={() => setModalTab(t)}
                  className={`py-2.5 px-4 text-xs font-semibold border-b-2 transition-colors capitalize ${modalTab===t ? 'border-emerald-500 text-emerald-700' : 'border-transparent text-slate-400 hover:text-slate-600'}`}>
                  {t === 'body' ? '📧 Email Body' : (() => {
                    // Real interactions vs. scanner / pre-fetch hits (is_bot) that are logged but never counted
                    const real = modalEvents.filter(e => !e.is_bot).length
                    const bots = modalEvents.length - real
                    return `📋 Events${modalEvents.length > 0 ? ` (${real}${bots > 0 ? ` · ${bots} blocked` : ''})` : ''}`
                  })()}
                </button>
              ))}
            </div>

            <div className="overflow-y-auto flex-1 p-5">
              {modalTab === 'body' ? (
                <div>
                  <div className="mb-4">
                    <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-1">Subject</p>
                    <p className="text-sm font-semibold text-slate-900">{viewingEmail.subject || '— no subject recorded —'}</p>
                  </div>
                  <div>
                    <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-2">Email Body</p>
                    <div className="bg-slate-50 rounded-lg p-4 border border-slate-200">
                      {viewingEmail.body
                        ? <p className="text-sm text-slate-700 whitespace-pre-wrap leading-relaxed">{viewingEmail.body}</p>
                        : <p className="text-sm text-slate-400 text-center py-6">Body not recorded for this send.</p>
                      }
                    </div>
                  </div>
                </div>
              ) : (
                <div>
                  {modalEventsLoading ? (
                    <p className="text-sm text-slate-400 text-center py-8">Loading events...</p>
                  ) : modalEvents.length === 0 ? (
                    <div className="text-center py-8">
                      <p className="text-sm text-slate-500 font-medium">No tracking events yet</p>
                      <p className="text-xs text-slate-400 mt-1">Opens and clicks appear here when the recipient interacts with the email.</p>
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                    <table className="w-full text-xs min-w-[560px]">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200">
                          {['Event','Time','IP Address','Device / Browser','URL'].map(h => (
                            <th key={h} className="px-3 py-2 text-left font-bold text-slate-500 uppercase tracking-wide">{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {modalEvents.map((ev, i) => {
                          const isBot    = !!ev.is_bot
                          const clickUrl = ev.event_type === 'click' && ev.target_url && !ev.target_url.startsWith('campaign:') ? ev.target_url : null
                          return (
                            <tr key={i} className={`border-b border-slate-100 hover:bg-slate-50 ${isBot ? 'opacity-50' : ''}`}>
                              <td className="px-3 py-2">
                                {isBot ? (
                                  <span className="badge text-[10px] bg-red-50 text-red-400 border border-red-200"
                                        title="Automated scanner / delivery pre-fetch (Gmail, Apple, Microsoft…). Not a real open — not counted.">
                                    🤖 Scanner · not counted
                                  </span>
                                ) : (
                                  <span className={`badge text-[10px] ${ev.event_type==='open' ? 'bg-blue-100 text-blue-700' : 'bg-amber-100 text-amber-700'}`}>
                                    {ev.event_type==='open' ? '👁 Opened' : '🖱 Clicked'}
                                  </span>
                                )}
                              </td>
                              <td className="px-3 py-2 text-slate-600 font-mono whitespace-nowrap">{new Date(parseInt(ev.created_at)).toLocaleString('en-IN')}</td>
                              <td className="px-3 py-2 text-slate-500 font-mono">{ev.ip||'—'}</td>
                              <td className="px-3 py-2 text-slate-600">{parseBrowser(ev.user_agent)}</td>
                              <td className="px-3 py-2 text-slate-500 max-w-[160px]">
                                {clickUrl
                                  ? <a href={clickUrl} target="_blank" rel="noreferrer" className="text-blue-600 hover:underline truncate block">{clickUrl.replace(/^https?:\/\//,'').substring(0,40)}…</a>
                                  : '—'}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
