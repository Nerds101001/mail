export const isValidEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)

// Placeholder values that mean "no name" — strip them so emails never say "Hi NA,"
const BLANK_NAMES = new Set(['na','n/a','n.a','n.a.','none','null','nil','unknown','-','--','---','?','name'])

export const enrichLead = (l) => {
  if (!l.email) return l

  // Sanitise name — clear any "missing data" placeholder before doing anything else
  if (l.name && BLANK_NAMES.has(l.name.trim().toLowerCase())) l.name = ''
  // Also clear names that are just whitespace or single characters that aren't real names
  if (l.name && l.name.trim().length < 2) l.name = ''

  const e = l.email.toLowerCase().trim()
  const [user, domain] = e.split('@')
  l.domain = domain || ''
  if (!l.pipelineStage) l.pipelineStage = 'COLD'

  const typos = { 'gmial.com':'gmail.com','gmal.com':'gmail.com','gnail.com':'gmail.com' }
  if (typos[domain]) l.status = 'TYPO'
  const disposable = ['mailinator.com','10minutemail.com','temp-mail.org','guerrillamail.com']
  if (disposable.includes(domain)) l.status = 'DISPOSABLE'
  // Tag personal/role-based for info only — still set to VALID so campaign sends to them
  const personal = ['gmail.com','yahoo.com','outlook.com','hotmail.com','icloud.com','aol.com','live.com']
  if (personal.includes(domain) && !['DISPOSABLE','TYPO'].includes(l.status)) l.emailType = 'PERSONAL'
  const roles = ['info','admin','support','sales','contact','hr','office','hello','marketing','team','jobs','billing']
  if (roles.includes(user) && !['DISPOSABLE','TYPO'].includes(l.status)) l.emailType = l.emailType || 'ROLE-BASED'
  // Only block truly invalid emails — personal and role-based are sendable
  if (!['SENT','REPLIED','FOLLOW-UP','INVALID','DUPLICATE','DISPOSABLE','TYPO','INVALID-LENGTH','UNSUBSCRIBED','BOUNCED','FAILED'].includes(l.status)) l.status = 'VALID'

  // Only auto-fill company from domain for real business domains.
  // Never derive a company name from free/personal providers (gmail, yahoo, etc.)
  const FREE_DOMAINS = new Set([
    'gmail.com','yahoo.com','yahoo.in','yahoo.co.in','outlook.com','hotmail.com',
    'icloud.com','aol.com','live.com','protonmail.com','proton.me','zoho.com',
    'ymail.com','rediffmail.com','mail.com','gmx.com','tutanota.com','fastmail.com',
  ])
  if (!l.company && domain && !FREE_DOMAINS.has(domain)) {
    // Capitalise first letter only — "acmecorp" → "Acmecorp", not "ACMECORP"
    const raw = domain.split('.')[0] || ''
    l.company = raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase()
  }
  if (!l.role) {
    if (e.includes('ceo') || e.includes('founder') || e.includes('owner')) l.role = 'FOUNDER'
    else if (e.includes('sales')) l.role = 'SALES'
    else if (e.includes('cto') || e.includes('tech')) l.role = 'CTO'
    else l.role = 'GENERAL'
  }
  l.priority = l.role === 'FOUNDER' ? 'HIGH' : (l.role === 'SALES' || l.role === 'CTO') ? 'MEDIUM' : 'LOW'
  l.score = l.role === 'FOUNDER' ? 90 : l.role === 'CTO' ? 75 : l.role === 'SALES' ? 70 : 40
  return l
}

export const PIPELINE_STAGES = ['COLD','CONTACTED','OPENED','REPLIED','HOT','DEMO','QUOTED','WON','LOST','UNSUBSCRIBED','NOT-INTERESTED']

// Which leads may be e-mailed at all. KEEP IN STEP with api/_sendable.js (scheduled campaigns use that copy).
// Not sendable: soft-deleted, no address, a status saying the address is bad/gone (INVALID, INVALID-LENGTH,
// TYPO, DISPOSABLE, DUPLICATE, BOUNCED), or UNSUBSCRIBED (status/stage), or stage NOT-INTERESTED.
// WON / LOST / REPLIED stay sendable on purpose. (The hard stop for opted-out addresses is the server's
// opt-out table, checked inside the send endpoints.)
// FAILED / BOUNCED: an earlier email to this address failed — never mailed again (owner's rule; the server
// enforces it too, see api/_sendable.js). To mail the person again, correct their e-mail address.
const NOT_SENDABLE_STATUS = new Set(['INVALID','INVALID-LENGTH','TYPO','DISPOSABLE','DUPLICATE','BOUNCED','FAILED','UNSUBSCRIBED'])
const NOT_SENDABLE_STAGE  = new Set(['UNSUBSCRIBED','NOT-INTERESTED'])
// One badge per do-not-mail reason. The server sets lead.suppression = ['optout','closure',…] (api/_suppression.js).
export const SUPPRESSION_META = {
  optout:       { label: 'Opted out',           icon: '🚫', cls: 'bg-slate-200 text-slate-700' },
  bounce:       { label: 'Hard bounce',         icon: '⚡', cls: 'bg-red-100 text-red-700' },
  failed:       { label: 'Send failed',         icon: '✗',  cls: 'bg-red-100 text-red-700' },
  closure:      { label: 'Closure hold',        icon: '🔒', cls: 'bg-purple-100 text-purple-700' },
  conversation: { label: 'Active conversation', icon: '💬', cls: 'bg-amber-100 text-amber-800' },
}
const STATUS_REASON = { INVALID: 'Invalid address', 'INVALID-LENGTH': 'Invalid address', TYPO: 'Typo in address', DISPOSABLE: 'Disposable address', DUPLICATE: 'Duplicate',
  BOUNCED: 'Hard bounce', FAILED: 'Send failed', UNSUBSCRIBED: 'Opted out' }

// WHY a lead will not be mailed → { code, label } — or null when it is send-safe.
// "VALID" + "in a group" is NOT enough: any do-not-mail flag blocks it. Used for targeting, the pre-send
// exclusion report and the badges, so they can never disagree.
export function sendBlockReason(l) {
  if (!l || typeof l !== 'object') return { code: 'missing', label: 'No such lead' }
  if (l.deleted) return { code: 'deleted', label: 'In trash' }
  if (!String(l.email || '').trim()) return { code: 'noemail', label: 'No email address' }
  const flags = Array.isArray(l.suppression) ? l.suppression : []
  if (flags.length) return { code: flags[0], label: (SUPPRESSION_META[flags[0]] || { label: flags[0] }).label }
  const st = String(l.status || '').toUpperCase()
  if (NOT_SENDABLE_STATUS.has(st)) return { code: 'status:' + st, label: STATUS_REASON[st] || st }
  const sg = String(l.pipelineStage || '').toUpperCase()
  if (sg === 'UNSUBSCRIBED') return { code: 'optout', label: 'Opted out' }
  if (sg === 'NOT-INTERESTED') return { code: 'stage:NOT-INTERESTED', label: 'Not interested' }
  return null
}
export function isSendable(l) { return sendBlockReason(l) === null }

export const STAGE_COLORS = {
  COLD:     { bg: 'bg-slate-100',   text: 'text-slate-600',   dot: '#94a3b8' },
  CONTACTED:{ bg: 'bg-blue-100',    text: 'text-blue-700',    dot: '#3b82f6' },
  OPENED:   { bg: 'bg-amber-100',   text: 'text-amber-700',   dot: '#f59e0b' },
  REPLIED:  { bg: 'bg-emerald-100', text: 'text-emerald-800', dot: '#059669' },
  HOT:      { bg: 'bg-red-100',     text: 'text-red-700',     dot: '#ef4444' },
  DEMO:     { bg: 'bg-purple-100',  text: 'text-purple-700',  dot: '#8b5cf6' },
  QUOTED:   { bg: 'bg-indigo-100',  text: 'text-indigo-700',  dot: '#6366f1' },
  WON:      { bg: 'bg-emerald-100', text: 'text-emerald-700', dot: '#10b981' },
  LOST:     { bg: 'bg-red-100',     text: 'text-red-600',     dot: '#ef4444' },
  UNSUBSCRIBED: { bg: 'bg-slate-100', text: 'text-slate-500', dot: '#94a3b8' },
  'NOT-INTERESTED': { bg: 'bg-slate-100', text: 'text-slate-500', dot: '#94a3b8' },
}

export const STATUS_COLORS = {
  VALID:       'bg-emerald-100 text-emerald-700',
  SENT:        'bg-blue-100 text-blue-700',
  REPLIED:     'bg-emerald-200 text-emerald-800',
  'FOLLOW-UP': 'bg-amber-100 text-amber-700',
  INVALID:     'bg-red-100 text-red-700',
  BOUNCED:     'bg-red-100 text-red-700',
  FAILED:      'bg-red-100 text-red-700',
  DUPLICATE:   'bg-orange-100 text-orange-700',
  PERSONAL:    'bg-slate-100 text-slate-600',
  'ROLE-BASED':'bg-blue-100 text-blue-600',
  DISPOSABLE:  'bg-red-100 text-red-600',
  TYPO:        'bg-amber-100 text-amber-600',
  UNSUBSCRIBED:'bg-slate-100 text-slate-500',
}

export const PAYMENT_COLORS = {
  PAID:    'bg-emerald-100 text-emerald-700',
  PENDING: 'bg-amber-100 text-amber-700',
  OVERDUE: 'bg-red-100 text-red-700',
}

export const daysDiff  = (d) => d ? Math.ceil((new Date(d) - Date.now()) / 86400000) : null
export const daysSince = (d) => d ? Math.floor((Date.now() - new Date(d)) / 86400000) : null

export const fmtCurrency = (n) => `₹${(parseFloat(n)||0).toLocaleString('en-IN')}`
export const fmtDate = (d) => d ? new Date(d).toLocaleDateString('en-IN', { day:'2-digit', month:'short', year:'numeric' }) : '—'
