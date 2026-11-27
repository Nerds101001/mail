import { useState, useEffect } from 'react'
import { useCRM } from '../store'
import { enrichLead, isValidEmail, PIPELINE_STAGES, STAGE_COLORS, STATUS_COLORS, fmtDate, isSendable, SUPPRESSION_META } from '../utils'
import { SuppressionBadges, SavedViews, setHold, exportEverything } from '../components/Suppression'
import { ago } from './Replies'
import { Modal, Btn, Input, Select, Textarea, Badge, Empty, PageHeader, toast } from '../components/ui'
import { Plus, Upload, CheckCircle, Zap, Trash2, UserCheck, Search, Filter, Flame, Users, Download, MessageSquare, RefreshCw, RotateCcw, AlertTriangle, Phone } from 'lucide-react'

export default function Leads() {
  const { leads, setLeads, profiles, settings, logActivity, pushToRedis, saveLeads, loadFromRedis, viewAs } = useCRM()
  const isAdmin = localStorage.getItem('crm_role') === 'admin'
  const [showTrash, setShowTrash] = useState(false)
  const [search, setSearch]   = useState('')
  const [stageF, setStageF]   = useState('')
  const [statusF, setStatusF] = useState('')
  const [priF, setPriF]       = useState('')
  const [groupF, setGroupF]   = useState('')
  const [replyF, setReplyF]   = useState('')   // reply filter: '' | 'replied' | 'auto' | 'none' (mailed, no reply)
  const [suppF, setSuppF]     = useState('')   // do-not-mail filter: '' | 'safe' | 'blocked' | optout | bounce | failed | closure | conversation
  const [exporting, setExporting] = useState(false)
  const [selected, setSelected] = useState(new Set())
  const [addOpen, setAddOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [editLead, setEditLead] = useState(null)
  const [importOpen, setImportOpen] = useState(false)
  const [groupName, setGroupName] = useState('')
  const [emailOpen, setEmailOpen] = useState(false)
  const [emailLead, setEmailLead] = useState(null)
  const [form, setForm] = useState({ name:'', email:'', company:'', phone:'', role:'GENERAL', category:'General', tags:'', notes:'', pipelineStage:'COLD', group:'' })
  const [csvText, setCsvText] = useState('')
  const [emailBody, setEmailBody] = useState('')
  const [emailSubject, setEmailSubject] = useState('')
  const [genLoading, setGenLoading] = useState(false)
  const [sendLoading, setSendLoading] = useState(false)
  const [verifying, setVerifying] = useState(false)
  const [scores, setScores] = useState({})
  const [researchingId, setResearchingId] = useState(null)
  const [notesOpen,  setNotesOpen]  = useState(false)
  const [notesLead,  setNotesLead]  = useState(null)
  const [notesList,  setNotesList]  = useState([])
  const [noteText,   setNoteText]   = useState('')
  const [notesSaving,setNotesSaving]= useState(false)
  const [bulkStage,  setBulkStage]  = useState('')
  const [callingId,  setCallingId]  = useState(null)   // lead whose AI call is being started
  const [checkReplies, setCheckReplies] = useState(false)
  const PAGE_SIZE = 75
  const [page, setPage] = useState(0)

  // Reset page when filters change
  useEffect(() => { setPage(0) }, [search, stageF, statusF, priF, groupF, suppF, replyF]) // eslint-disable-line

  // Auto-load engagement scores on mount (only first page for speed)
  useEffect(() => {
    if (leads.length > 0) fetchScores(leads.slice(0, PAGE_SIZE))
  }, []) // eslint-disable-line

  // Active (non-deleted) leads — basis for all normal views
  const activeLeads  = leads.filter(l => !l.deleted)
  const deletedLeads = leads.filter(l => !!l.deleted)

  // Get unique groups for filter (exclude deleted)
  const uniqueGroups = [...new Set(activeLeads.map(l => l.group).filter(Boolean))].sort()

  // Calculate group statistics (exclude deleted)
  const groupStats = uniqueGroups.map(group => ({
    name: group,
    count: activeLeads.filter(l => l.group === group).length,
    // "valid" is NOT "safe to mail": count what a campaign would really send to, and what is held back
    sendable: activeLeads.filter(l => l.group === group && isSendable(l)).length,
    blocked:  activeLeads.filter(l => l.group === group && !isSendable(l)).length,
  }))
  const defaultGroupCount = activeLeads.filter(l => !l.group || l.group === 'Default').length

  // Normal filtered view (always excludes deleted)
  const filtered = activeLeads.filter(l => {
    const s = search.toLowerCase()
    return (!s || [l.name||'',l.email||'',l.company||''].join(' ').toLowerCase().includes(s))
      && (!stageF  || l.pipelineStage === stageF)
      && (!statusF || l.status === statusF)
      && (!priF    || l.priority === priF)
      && (!groupF  || l.group === groupF)
      && (!replyF  || (replyF === 'replied' ? !!l.repliedAt : replyF === 'auto' ? (!!l.autoReplyAt && !l.repliedAt) : (!l.repliedAt && (['SENT','FOLLOW-UP'].includes(l.status) || (l.pipelineStage && l.pipelineStage !== 'COLD')))))
      && (!suppF   || (suppF === 'safe' ? isSendable(l) : suppF === 'blocked' ? !isSendable(l) : (l.suppression || []).includes(suppF)))
  })

  // Trash filtered view
  const filteredTrash = deletedLeads.filter(l => {
    const s = search.toLowerCase()
    return !s || [l.name||'',l.email||'',l.company||''].join(' ').toLowerCase().includes(s)
  })

  const displayList = showTrash ? filteredTrash : filtered
  const totalPages  = Math.ceil(displayList.length / PAGE_SIZE)
  const paginated   = displayList.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)

  function save(newLeads) {
    setLeads(newLeads)
    saveLeads(newLeads)
  }

  async function fetchScores(leadList) {
    try {
      const ids = leadList.map(l => l.id).join(',')
      const res = await fetch(`/api/ops?type=lead-scores&ids=${ids}`)
      const data = await res.json()
      setScores(prev => ({ ...prev, ...data }))
    } catch { /* silent */ }
  }

  async function addLead() {
    if (!form.name || !form.email) { toast('Name and email required', 'error'); return }
    if (!isValidEmail(form.email)) { toast('Invalid email', 'error'); return }
    if (leads.find(l => l.email.toLowerCase() === form.email.toLowerCase())) { toast('Email already exists', 'error'); return }

    // Auto-verify email via MX DNS check
    let status = 'VALID'
    try {
      const vr = await fetch(`/api/ops?type=verify-email&email=${encodeURIComponent(form.email)}`)
      const vd = await vr.json()
      if (!vd.valid) { status = 'INVALID'; toast(`⚠ Email may be invalid: ${vd.reason}`, 'warn') }
    } catch { /* non-blocking */ }

    const l = enrichLead({ id:'lead_'+Date.now(), ...form, status, email:form.email.toLowerCase(), tags:form.tags.split(',').map(t=>t.trim()).filter(Boolean), opens:0, clicks:0, score:40, lastSent:'', domain:'', priority:'LOW', createdAt:new Date().toISOString() })
    save([...leads, l])
    logActivity(`Added lead: ${form.name} <${form.email}>`)
    toast(`${form.name} added${status === 'INVALID' ? ' (invalid email flagged)' : ''}`, status === 'INVALID' ? 'warn' : 'success')
    setAddOpen(false)
    setForm({ name:'', email:'', company:'', phone:'', role:'GENERAL', category:'General', tags:'', notes:'', pipelineStage:'COLD', group:'' })

    // Auto-suggest AI research note if company is provided and API key exists
    if (form.company && settings?.openaiKey && !form.notes) {
      researchLead({ id: l.id, name: form.name, company: form.company, category: form.category, role: form.role }, [...leads, l])
    }
  }

  function openEditLead(lead) {
    setEditLead(lead)
    setForm({
      name: lead.name || '',
      email: lead.email || '',
      company: lead.company || '',
      phone: lead.phone || '',
      role: lead.role || 'GENERAL',
      category: lead.category || 'General',
      tags: (lead.tags || []).join(', '),
      notes: lead.notes || '',
      pipelineStage: lead.pipelineStage || 'COLD',
      group: lead.group || ''
    })
    setEditOpen(true)
  }

  function updateLead() {
    if (!form.name || !form.email) { toast('Name and email required', 'error'); return }
    if (!isValidEmail(form.email)) { toast('Invalid email', 'error'); return }

    const existingLead = leads.find(l => l.email.toLowerCase() === form.email.toLowerCase() && l.id !== editLead.id)
    if (existingLead) { toast('Email already exists', 'error'); return }

    const updatedLead = {
      ...editLead,
      ...form,
      email: form.email.toLowerCase(),
      tags: form.tags.split(',').map(t=>t.trim()).filter(Boolean),
      updatedAt: new Date().toISOString()
    }
    // An opted-out contact stays opted out (the server would undo a change anyway). Re-subscribe is deliberate.
    const stayedOptedOut = (editLead.status === 'UNSUBSCRIBED' || editLead.pipelineStage === 'UNSUBSCRIBED') && form.email.toLowerCase() === (editLead.email || '').toLowerCase()
    if (stayedOptedOut) {
      updatedLead.pipelineStage = 'UNSUBSCRIBED'
      updatedLead.status = 'UNSUBSCRIBED'
      if (form.pipelineStage !== 'UNSUBSCRIBED') toast('This contact has opted out — stage kept as UNSUBSCRIBED. Use "Re-subscribe" on the Interests page to mail them again.', 'info')
    }

    const newLeads = leads.map(l => l.id === editLead.id ? updatedLead : l)
    save(newLeads)
    logActivity(`Updated lead: ${form.name} <${form.email}>`)
    toast(`${form.name} updated`, 'success')
    setEditOpen(false)
    setEditLead(null)
    setForm({ name:'', email:'', company:'', phone:'', role:'GENERAL', category:'General', tags:'', notes:'', pipelineStage:'COLD', group:'' })
  }

  function deleteLead(id) {
    if (!confirm('Move this lead to Trash?')) return
    const deletedAt = new Date().toISOString()
    const deletedBy = localStorage.getItem('crm_email') || localStorage.getItem('crm_role') || 'user'
    save(leads.map(l => l.id === id ? { ...l, deleted: true, deletedAt, deletedBy } : l))
    toast('Lead moved to Trash — admins can restore it', 'info')
  }

  function bulkDelete() {
    if (!selected.size) { toast('Select leads first', 'info'); return }
    if (!confirm(`Move ${selected.size} leads to Trash?`)) return
    const deletedAt = new Date().toISOString()
    const deletedBy = localStorage.getItem('crm_email') || localStorage.getItem('crm_role') || 'user'
    save(leads.map(l => selected.has(l.id) ? { ...l, deleted: true, deletedAt, deletedBy } : l))
    setSelected(new Set())
    toast(`${selected.size} leads moved to Trash`, 'info')
  }

  function restoreLead(id) {
    const updated = leads.map(l => l.id === id ? { ...l, deleted: false, deletedAt: undefined, deletedBy: undefined } : l)
    save(updated)
    toast('Lead restored ✓', 'success')
  }

  function bulkRestore() {
    if (!selected.size) { toast('Select leads first', 'info'); return }
    const updated = leads.map(l => selected.has(l.id) ? { ...l, deleted: false, deletedAt: undefined, deletedBy: undefined } : l)
    save(updated)
    setSelected(new Set())
    toast(`${selected.size} leads restored ✓`, 'success')
  }

  function permanentDelete(id) {
    if (!confirm('Permanently delete this lead? This CANNOT be undone.')) return
    save(leads.filter(l => l.id !== id))
    toast('Lead permanently deleted', 'info')
  }

  function bulkPermanentDelete() {
    if (!selected.size) { toast('Select leads first', 'info'); return }
    if (!confirm(`Permanently delete ${selected.size} leads? This CANNOT be undone.`)) return
    save(leads.filter(l => !selected.has(l.id)))
    setSelected(new Set())
    toast(`${selected.size} leads permanently deleted`, 'info')
  }

  function emptyTrash() {
    if (!deletedLeads.length) return
    if (!confirm(`Permanently delete ALL ${deletedLeads.length} trashed leads? This CANNOT be undone.`)) return
    save(leads.filter(l => !l.deleted))
    setSelected(new Set())
    toast('Trash emptied', 'info')
  }

  function changeStage(id, stage) {
    const newLeads = leads.map(l => l.id === id ? { ...l, pipelineStage: stage } : l)
    save(newLeads)
    toast(`Stage updated → ${stage}`, 'success')
  }

  async function importCSV() {
    const lines = csvText.trim().split('\n').map(l => l.trim()).filter(Boolean)
    if (lines.length < 2) { toast('Need header + at least 1 row', 'error'); return }
    const headers = lines[0].split(',').map(h => h.trim().toLowerCase())
    const ni = headers.indexOf('name'), ei = headers.indexOf('email')
    if (ei < 0) { toast('CSV must have Email column', 'error'); return }

    const fresh = []
    const updated = []
    let skippedStats = { invalidEmail: 0, emptyEmail: 0, processed: 0 }

    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',').map(c => c.trim().replace(/^"|"$/g, ''))
      const email = cols[ei] || ''

      if (!email) { skippedStats.emptyEmail++; continue }

      // Handle comma-separated emails — split and create multiple leads
      const emails = email.split(';').map(e => e.trim()).filter(Boolean)

      for (const singleEmail of emails) {
        if (!isValidEmail(singleEmail)) { skippedStats.invalidEmail++; continue }

        const ci = headers.indexOf('company'), phi = headers.indexOf('phone')
        const cati = headers.indexOf('category'), tagi = headers.indexOf('tags'), ni2 = headers.indexOf('notes')
        const name     = ni >= 0   ? (cols[ni]   || '') : ''
        const company  = ci >= 0   ? (cols[ci]   || '') : ''
        const phone    = phi >= 0  ? (cols[phi]  || '') : ''
        const category = cati >= 0 ? (cols[cati] || 'General') : 'General'
        const tags     = tagi >= 0 ? cols[tagi].split(';').map(t=>t.trim()).filter(Boolean) : []
        const notes    = ni2 >= 0  ? (cols[ni2]  || '') : ''
        const group    = groupName || 'Default'

        // Check if lead already exists
        const existingLead = leads.find(l => l.email.toLowerCase() === singleEmail.toLowerCase())

        if (existingLead) {
          // Update existing lead if phone or other fields are provided
          const updatedLead = { ...existingLead }
          if (phone) updatedLead.phone = phone
          if (name) updatedLead.name = name
          if (company) updatedLead.company = company
          if (notes) updatedLead.notes = notes
          // Only update tags if provided and non-empty
          if (tags.length > 0) updatedLead.tags = tags
          updated.push(updatedLead)
        } else {
          // Add new lead
          skippedStats.processed++
          fresh.push(enrichLead({
            id:'lead_'+(Date.now()+i+fresh.length),
            name, email: singleEmail.toLowerCase(), company, phone, role:'',
            category, tags, notes, group,
            status:'VALID', pipelineStage:'COLD', stage:'',
            opens:0, clicks:0, score:40, lastSent:'', domain:'', priority:'LOW',
            createdAt:new Date().toISOString()
          }))
        }
      }
    }

    if (!fresh.length && !updated.length) {
      const totalSkipped = skippedStats.invalidEmail + skippedStats.emptyEmail
      toast(`No new leads or updates. Skipped: ${totalSkipped} (${skippedStats.invalidEmail} invalid, ${skippedStats.emptyEmail} empty)`, 'warn')
      return
    }

    // Merge updates back into leads and combine with new leads
    let newLeads = leads.map(l => {
      const upd = updated.find(u => u.id === l.id)
      return upd ? upd : l
    })
    newLeads = [...newLeads, ...fresh]

    if (fresh.length > 0) {
      toast(`Verifying ${fresh.length} new emails...`, 'info')
      try {
        const vr = await fetch('/api/ops?type=verify-bulk', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ emails: fresh.map(l => l.email) }) })
        const { results } = await vr.json()
        let invalid = 0
        newLeads.forEach(l => {
          if (fresh.find(f => f.id === l.id) && results[l.email] && !results[l.email].valid) { l.status = 'INVALID'; invalid++ }
        })
        save(newLeads)
        const totalRows = lines.length - 1
        const totalSkipped = skippedStats.invalidEmail + skippedStats.emptyEmail
        logActivity(`CSV import: ${fresh.length} new + ${updated.length} updated leads | ${totalSkipped} skipped`)
        toast(`✅ Imported ${fresh.length} new + Updated ${updated.length} | Skipped: ${totalSkipped}`, 'success')
      } catch {
        save(newLeads)
        logActivity(`CSV import: ${fresh.length} new + ${updated.length} updated leads (verification skipped)`)
        toast(`✅ Imported ${fresh.length} new + Updated ${updated.length} (verification skipped)`, 'success')
      }
    } else if (updated.length > 0) {
      // Only updates, no new leads to verify
      save(newLeads)
      logActivity(`CSV import: ${updated.length} leads updated`)
      toast(`✅ Updated ${updated.length} leads`, 'success')
    }

    setImportOpen(false); setCsvText(''); setGroupName('')
  }

  async function researchLead(lead, currentLeads) {
    if (!settings?.openaiKey) { toast('Set NVIDIA API key in Settings first', 'error'); return }
    setResearchingId(lead.id)
    try {
      const res = await fetch('/api/ops?type=generate-ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey: settings.openaiKey,
          count: 1,
          name: lead.name,
          company: lead.company || '',
          role: lead.role || 'decision maker',
          category: lead.category || 'Business',
          brief: { product: 'B2B software/ERP solutions', industries: lead.category || '' },
          customPrompt: `Do NOT write a sales email. Instead, write ONLY a 1-2 sentence personalization note (max 40 words) that describes what pain points ${lead.company || 'this company'} likely faces based on their industry (${lead.category || 'general business'}), and what specific angle would make a cold email resonate. Format: plain text, no JSON, no subject line, just the note.`
        })
      })
      const data = await res.json()
      const raw = data.variants?.[0]?.body || data.body || ''
      const note = raw.replace(/^(hi|dear|hello).*/im, '').replace(/best,[\s\S]*/i, '').trim().slice(0, 200)
      if (note) {
        const updated = (currentLeads || leads).map(l => l.id === lead.id ? { ...l, notes: note } : l)
        save(updated)
        toast(`AI note added for ${lead.name}`, 'success')
      }
    } catch(e) { toast('Research failed: ' + e.message, 'error') }
    setResearchingId(null)
  }

  async function verifyAllEmails() {
    setVerifying(true)
    try {
      const emails = leads.map(l => l.email)
      const res = await fetch('/api/ops?type=verify-bulk', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ emails }) })
      const { results } = await res.json()
      const newLeads = leads.map(l => {
        const r = results[l.email]
        if (!r) return l
        return { ...l, status: r.valid ? (l.status === 'INVALID' ? 'VALID' : l.status) : 'INVALID' }
      })
      const invalidCount = Object.values(results).filter(r => !r.valid).length
      save(newLeads)
      toast(`Verified ${emails.length} emails — ${invalidCount} invalid`, invalidCount > 0 ? 'warn' : 'success')
    } catch(e) { toast('Verification failed: ' + e.message, 'error') }
    setVerifying(false)
  }

  function exportCSV() {
    const rows = filtered.length > 0 ? filtered : leads
    const headers = ['Name','Email','Company','Phone','Role','Category','Group','Pipeline Stage','Status','Priority','Score','Opens','Clicks','Last Sent','Tags','Notes','Created At']
    const escape = (v) => {
      const s = String(v == null ? '' : v)
      return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s
    }
    const csvRows = [
      headers.join(','),
      ...rows.map(l => [
        l.name, l.email, l.company, l.phone, l.role, l.category,
        l.group || 'Default', l.pipelineStage || 'COLD', l.status,
        l.priority, l.score, l.opens || 0, l.clicks || 0,
        l.lastSent ? new Date(l.lastSent).toLocaleDateString('en-IN') : '',
        (l.tags || []).join('; '), l.notes,
        l.createdAt ? new Date(l.createdAt).toLocaleDateString('en-IN') : '',
      ].map(escape).join(','))
    ]
    const blob = new Blob([csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `leads_export_${new Date().toISOString().slice(0,10)}.csv`
    a.click()
    URL.revokeObjectURL(url)
    toast(`Exported ${rows.length} leads`, 'success')
  }

  async function generateEmail() {
    if (!settings.openaiKey) { toast('Set NVIDIA API key in Settings', 'error'); return }
    setGenLoading(true)
    try {
      const res = await fetch('/api/ops?type=generate-ai', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ name:emailLead.name, company:emailLead.company||'their company', role:emailLead.role||'', category:emailLead.category||'', apiKey:settings.openaiKey, notes: emailLead.notes || '' }) })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      const v = data.variants?.[0] || data
      setEmailSubject(v.subject); setEmailBody(v.body)
    } catch(e) { toast('AI failed: '+e.message, 'error') }
    setGenLoading(false)
  }

  async function sendEmail() {
    const activeProfiles = profiles.filter(p => p.active)
    if (!activeProfiles.length) { toast('Add a sender profile in Settings', 'error'); return }
    const profile = activeProfiles[0]
    const body    = emailBody.trim()
    const subject = emailSubject.trim()
    if (!subject) { toast('Enter a subject line', 'error'); return }
    if (!body)    { toast('Enter email content', 'error'); return }
    setSendLoading(true)
    try {
      const endpoint = profile.type === 'gmail' ? '/api/send-email' : '/api/send-smtp'
      const payload = { leadId:emailLead.id, to:emailLead.email, subject, body, senderName:'Pawan Kumar - Enginerds Tech Solution', replyTo:'contact@enginerds.in' }
      if (profile.type === 'smtp') payload.smtpConfig = profile
      if (profile.type === 'gmail') payload.gmailUser = profile.user
      const res = await fetch(endpoint, { method:'POST', headers:{'Content-Type':'application/json', Authorization:`Bearer ${localStorage.getItem('crm_token')||''}`}, body:JSON.stringify(payload) })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      if (data.skipped) { toast('Skipped — unsubscribed', 'info'); setEmailOpen(false); return }
      const newLeads = leads.map(l => l.id === emailLead.id ? { ...l, status:'SENT', stage:'1', lastSent:new Date().toISOString(), pipelineStage: ['CONTACTED','OPENED','HOT','DEMO','QUOTED','WON'].includes(l.pipelineStage) ? l.pipelineStage : 'CONTACTED' } : l)
      save(newLeads)
      logActivity(`Sent email to: ${emailLead.name}`)
      toast('Email sent ✓', 'success')
      setEmailOpen(false)
    } catch(e) { toast('Send failed: '+e.message, 'error') }
    setSendLoading(false)
  }

  const toggleSelect = (id) => setSelected(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  const toggleAll = () => setSelected(selected.size === displayList.length ? new Set() : new Set(displayList.map(l => l.id)))

  // AI voice call through Retell (api/calls.js). The server refuses opted-out / not-interested leads.
  async function startCall(l) {
    if (!confirm(`Start an AI call to ${l.name || l.email} at ${l.phone}?`)) return
    setCallingId(l.id)
    try {
      const r = await fetch('/api/calls?type=start', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('crm_token') || ''}` }, body: JSON.stringify({ leadId: l.id }) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`)
      toast(`📞 Calling ${d.to} — result will appear under AI Calls`, 'success')
    } catch (e) { toast('Call not started: ' + e.message, 'error') }
    setCallingId(null)
  }

  // Closure / active-conversation hold: the server refuses every email to a held address until it is released
  // (Interests → On hold). Works on the selected leads.
  async function bulkHold(holdType) {
    const ids = [...selected]
    if (!ids.length) return
    const label = holdType === 'closure' ? 'closure hold' : 'active-conversation hold'
    const reason = prompt(`Put ${ids.length} contact(s) on ${label}.\n\nReason (shown next to the badge and in exports):`, '')
    if (reason === null) return
    try {
      const d = await setHold({ leadIds: ids, holdType, reason: reason.trim(), viewAs })
      toast(`${d.added} contact(s) put on ${label} — they will not be emailed until released`, 'success')
      setSelected(new Set()); await loadFromRedis()
    } catch (e) { toast('Hold not saved: ' + e.message, 'error') }
  }

  // One click: leads + central unsubscribe list + hold/exclusion records, as three CSV files.
  async function exportAll() {
    const filteredNow = filtered.length < activeLeads.length
    setExporting(true)
    try {
      const c = await exportEverything({ ids: filteredNow ? filtered.map(l => l.id) : null, viewAs })
      toast(`Exported ${c.leads} lead(s)${filteredNow ? ' (current filter)' : ''}, ${c.unsubscribes} unsubscribe(s), ${c.exclusions} hold/exclusion record(s) — 3 files`, 'success')
    } catch (e) { toast('Export failed: ' + e.message, 'error') }
    setExporting(false)
  }

  function bulkChangeStage() {
    if (!selected.size || !bulkStage) { toast('Select leads and a stage', 'info'); return }
    // opted-out contacts are left alone (unless the target IS "UNSUBSCRIBED") — see updateLead above
    const lockedOut = l => bulkStage !== 'UNSUBSCRIBED' && (l.status === 'UNSUBSCRIBED' || l.pipelineStage === 'UNSUBSCRIBED')
    let skippedOptedOut = 0
    const newLeads = leads.map(l => {
      if (!selected.has(l.id)) return l
      if (lockedOut(l)) { skippedOptedOut++; return l }
      return { ...l, pipelineStage: bulkStage }
    })
    save(newLeads); setSelected(new Set()); setBulkStage('')
    toast(`Updated ${selected.size - skippedOptedOut} leads → ${bulkStage}` + (skippedOptedOut ? ` (${skippedOptedOut} opted-out contact(s) left unchanged)` : ''), 'success')
  }

  async function openNotes(lead) {
    setNotesLead(lead); setNotesList([]); setNoteText(''); setNotesOpen(true)
    try {
      const r = await fetch(`/api/notes?leadId=${lead.id}`, { headers: { Authorization: `Bearer ${localStorage.getItem('crm_token')||''}` } })
      setNotesList(await r.json())
    } catch {}
  }

  async function addNote() {
    if (!noteText.trim()) return
    setNotesSaving(true)
    try {
      const r = await fetch('/api/notes', { method:'POST', headers:{ Authorization:`Bearer ${localStorage.getItem('crm_token')||''}`, 'Content-Type':'application/json' },
        body: JSON.stringify({ leadId: notesLead.id, content: noteText.trim(), note_type:'note' }) })
      const d = await r.json()
      if (d.note) { setNotesList(prev => [d.note, ...prev]); setNoteText('') }
    } catch { toast('Failed to save note', 'error') }
    setNotesSaving(false)
  }

  async function deleteNote(noteId) {
    await fetch(`/api/notes?noteId=${noteId}`, { method:'DELETE', headers:{ Authorization:`Bearer ${localStorage.getItem('crm_token')||''}` } })
    setNotesList(prev => prev.filter(n => n.id !== noteId))
  }

  async function doCheckReplies() {
    setCheckReplies(true)
    try {
      const r = await fetch('/api/check-replies', { headers:{ Authorization:`Bearer ${localStorage.getItem('crm_token')||''}` } })
      const d = await r.json()
      if (d.ok === false) {
        toast(d.reason === 'Gmail not connected' ? 'No Gmail mailbox is connected — replies cannot be checked' : 'The mailbox could not be read — open the Replies page for details', 'error')
      } else if (d.repliesFound > 0) {
        toast(`🚨 ${d.repliesFound} new repl${d.repliesFound===1?'y':'ies'} detected! See the Replies page.`, 'success')
        // Refresh leads
        const lr = await fetch('/api/get-crm-data', { headers:{ Authorization:`Bearer ${localStorage.getItem('crm_token')||''}` } })
        const ld = await lr.json()
        if (ld.leads) { setLeads(ld.leads); saveLeads(ld.leads) }
      } else {
        toast('No new replies found', 'info')
      }
    } catch { toast('Check failed', 'error') }
    setCheckReplies(false)
  }

  return (
    <div>
      <PageHeader title="Lead Management" subtitle={`${activeLeads.length} active leads${deletedLeads.length > 0 ? ` · ${deletedLeads.length} in trash` : ''}`}>
        {!showTrash && <Btn variant="secondary" size="sm" onClick={() => setImportOpen(true)}><Upload size={14} /> Import CSV</Btn>}
        {isAdmin && !showTrash && (
          <Btn variant="secondary" size="sm" onClick={exportCSV} title={filtered.length < activeLeads.length ? `Export ${filtered.length} filtered leads` : `Export all ${activeLeads.length} leads`}>
            <Download size={14} /> Export CSV
          </Btn>
        )}
        {!showTrash && <Btn variant="secondary" size="sm" onClick={exportAll} disabled={exporting} title="Leads (stable IDs, original batch, current group, status, stage, timestamps) + the central unsubscribe list + hold/exclusion records with reasons — three CSV files"><Download size={14} /> {exporting ? 'Exporting…' : filtered.length < activeLeads.length ? `Full export (${filtered.length} filtered)` : 'Full export (3 files)'}</Btn>}
        {!showTrash && <Btn variant="secondary" size="sm" onClick={verifyAllEmails} disabled={verifying}>{verifying ? 'Verifying...' : <><CheckCircle size={14}/> Re-Verify</>}</Btn>}
        {!showTrash && <Btn variant="secondary" size="sm" onClick={doCheckReplies} disabled={checkReplies}><RefreshCw size={14}/>{checkReplies?'Checking…':'Check Replies'}</Btn>}
        {isAdmin && deletedLeads.length > 0 && (
          <Btn variant={showTrash ? 'primary' : 'secondary'} size="sm" onClick={() => { setShowTrash(t => !t); setSelected(new Set()); setPage(0) }}>
            <Trash2 size={14} /> {showTrash ? 'Back to Leads' : `Trash (${deletedLeads.length})`}
          </Btn>
        )}
        {!showTrash && <Btn variant="primary" onClick={() => setAddOpen(true)}><Plus size={14} /> Add Lead</Btn>}
      </PageHeader>

      {/* Group Statistics */}
      {!showTrash && (groupStats.length > 0 || defaultGroupCount > 0) && (
        <div className="mb-6">
          <h3 className="text-sm font-bold text-slate-900 mb-3">📊 Group Statistics</h3>
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3">
            {defaultGroupCount > 0 && (
              <div className="bg-slate-50 rounded-lg p-3 border border-slate-200">
                <div className="text-xs text-slate-500 mb-1">Default</div>
                <div className="text-lg font-bold text-slate-900">{defaultGroupCount}</div>
                <div className="text-xs text-slate-500">{activeLeads.filter(l => (!l.group || l.group === 'Default') && isSendable(l)).length} send-safe</div>
              </div>
            )}
            {groupStats.map(stat => (
              <div
                key={stat.name}
                className="bg-blue-50 rounded-lg p-3 border border-blue-200 cursor-pointer hover:bg-blue-100 transition-colors"
                onClick={() => setGroupF(groupF === stat.name ? '' : stat.name)}
              >
                <div className="text-xs text-blue-600 mb-1 font-medium truncate">{stat.name}</div>
                <div className="text-lg font-bold text-blue-900">{stat.count}</div>
                <div className="text-xs text-blue-600">{stat.sendable} send-safe{stat.blocked > 0 && <span className="text-red-500"> · {stat.blocked} held/excluded</span>}</div>
              </div>
            ))}
          </div>
          {groupF && (
            <div className="mt-2">
              <button onClick={() => setGroupF('')} className="text-xs text-blue-600 hover:underline">✕ Clear group filter: "{groupF}"</button>
            </div>
          )}
        </div>
      )}

      {/* Trash banner */}
      {showTrash && (
        <div className="mb-4 flex items-center gap-3 px-4 py-3 bg-red-50 border border-red-200 rounded-xl">
          <AlertTriangle size={15} className="text-red-500 flex-shrink-0" />
          <p className="text-sm text-red-700 flex-1">
            <strong>Trash</strong> — {deletedLeads.length} deleted lead{deletedLeads.length !== 1 ? 's' : ''}. Restore to bring them back, or permanently delete to erase forever.
          </p>
          {deletedLeads.length > 0 && (
            <Btn variant="danger" size="sm" onClick={emptyTrash}>Empty Trash</Btn>
          )}
        </div>
      )}

      {/* Filters */}
      <div className="flex gap-2 mb-4 flex-wrap">
        <div className="relative flex-1 min-w-[200px] max-w-xs">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input className="input pl-9" placeholder="Search name, email, company..." value={search} onChange={e => setSearch(e.target.value)} />
        </div>
        {!showTrash && <>
          <select className="input w-36" value={stageF} onChange={e => setStageF(e.target.value)}>
            <option value="">All Stages</option>
            {PIPELINE_STAGES.map(s => <option key={s}>{s}</option>)}
          </select>
          <select className="input w-36" value={statusF} onChange={e => setStatusF(e.target.value)}>
            <option value="">All Status</option>
            {['VALID','SENT','REPLIED','FOLLOW-UP','INVALID','DUPLICATE','BOUNCED','FAILED','UNSUBSCRIBED'].map(s => <option key={s}>{s}</option>)}
          </select>
          <select className="input w-44" value={suppF} onChange={e => setSuppF(e.target.value)} title="Do-not-mail filter">
            <option value="">Any mail safety</option>
            <option value="safe">✓ Send-safe only</option>
            <option value="blocked">⛔ Not mailable (any reason)</option>
            {Object.entries(SUPPRESSION_META).map(([k, m]) => <option key={k} value={k}>{m.icon} {m.label}</option>)}
          </select>
          <select className="input w-40" value={replyF} onChange={e => setReplyF(e.target.value)} title="Reply filter — replies are read from your connected Gmail mailbox">
            <option value="">Any reply state</option>
            <option value="replied">↩ Replied</option>
            <option value="none">Mailed, no reply</option>
            <option value="auto">🤖 Auto-reply only</option>
          </select>
          <select className="input w-32" value={priF} onChange={e => setPriF(e.target.value)}>
            <option value="">All Priority</option>
            <option>HIGH</option><option>MEDIUM</option><option>LOW</option>
          </select>
          <select className="input w-36" value={groupF} onChange={e => setGroupF(e.target.value)}>
            <option value="">All Groups</option>
            {uniqueGroups.map(g => <option key={g} value={g}>{g}</option>)}
          </select>
          <SavedViews page="leads" current={{ search, stageF, statusF, priF, groupF, suppF, replyF }}
            onApply={v => { setSearch(v.search || ''); setStageF(v.stageF || ''); setStatusF(v.statusF || ''); setPriF(v.priF || ''); setGroupF(v.groupF || ''); setSuppF(v.suppF || ''); setReplyF(v.replyF || '') }} />
        </>}
        {selected.size > 0 && (
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-indigo-600">{selected.size} selected</span>
            {showTrash ? (<>
              <Btn variant="secondary" size="sm" onClick={bulkRestore}><RotateCcw size={13} /> Restore</Btn>
              <Btn variant="danger" size="sm" onClick={bulkPermanentDelete}><Trash2 size={13} /> Delete Forever</Btn>
            </>) : (<>
              <select className="text-xs border border-slate-200 rounded-lg px-2 py-1.5 bg-white text-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-300"
                value={bulkStage} onChange={e => setBulkStage(e.target.value)}>
                <option value="">→ Change stage</option>
                {PIPELINE_STAGES.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
              {bulkStage && <Btn variant="secondary" size="sm" onClick={bulkChangeStage}>Apply</Btn>}
              <select className="text-xs border border-slate-200 rounded-lg px-2 py-1.5 bg-white text-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-300"
                value="" onChange={e => { if (e.target.value) bulkHold(e.target.value) }} title="Stop all emails to the selected contacts until the hold is released">
                <option value="">⏸ Put on hold…</option>
                <option value="closure">🔒 Closure hold</option>
                <option value="conversation">💬 Active conversation</option>
              </select>
              <Btn variant="danger" size="sm" onClick={bulkDelete}><Trash2 size={13} /> Delete</Btn>
            </>)}
          </div>
        )}
      </div>

      {/* Table — scrollable on mobile */}
      <div className="card overflow-hidden">
        <div className="overflow-x-auto -webkit-overflow-scrolling-touch">
        <table className="w-full text-sm min-w-[700px]">
          <thead>
            <tr className={`border-b border-slate-200 ${showTrash ? 'bg-red-50' : 'bg-slate-50'}`}>
              <th className="px-4 py-3 w-10"><input type="checkbox" className="rounded" checked={selected.size === displayList.length && displayList.length > 0} onChange={toggleAll} /></th>
              <th className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">Name</th>
              <th className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">Email</th>
              <th className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">Phone</th>
              <th className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">Company</th>
              <th className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">Group</th>
              {showTrash ? (<>
                <th className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">Deleted At</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">Deleted By</th>
              </>) : (<>
                <th className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">Stage</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">Status</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">Score</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">Opens</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">Last Sent</th>
              </>)}
              <th className="px-4 py-3 text-left text-xs font-bold text-slate-500 uppercase tracking-wide">Actions</th>
            </tr>
          </thead>
          <tbody>
            {displayList.length === 0 ? (
              <tr><td colSpan={showTrash ? 9 : 12}><Empty icon={showTrash ? Trash2 : Users} title={showTrash ? 'Trash is empty' : 'No leads found'} sub={showTrash ? 'Deleted leads will appear here' : 'Try adjusting your filters'} /></td></tr>
            ) : paginated.map(l => {
              const sc = STAGE_COLORS[l.pipelineStage] || STAGE_COLORS.COLD
              const stc = STATUS_COLORS[l.status] || 'bg-slate-100 text-slate-600'
              const isHot = (l.opens >= 2 || l.clicks >= 1) && !['WON','LOST','UNSUBSCRIBED'].includes(l.pipelineStage)
              return (
                <tr key={l.id} className="table-row">
                  <td className="px-4 py-3"><input type="checkbox" className="rounded" checked={selected.has(l.id)} onChange={() => toggleSelect(l.id)} /></td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <div className="w-7 h-7 rounded-full bg-emerald-100 flex items-center justify-center text-xs font-bold text-emerald-700 flex-shrink-0">
                        {l.name ? l.name[0].toUpperCase() : '?'}
                      </div>
                      <span className="font-semibold text-slate-900">{l.name || '—'}</span>
                      {isHot && <Flame size={13} className="text-red-500" />}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-slate-500 font-mono text-xs">{l.email}</td>
                  <td className="px-4 py-3 text-slate-600 text-xs">{l.phone || '—'}</td>
                  <td className="px-4 py-3 text-slate-600">{l.company || '—'}</td>
                  <td className="px-4 py-3">
                    <span className="badge text-[11px] bg-blue-100 text-blue-700">{l.group || 'Default'}</span>
                  </td>
                  {showTrash ? (<>
                    <td className="px-4 py-3 text-slate-400 text-xs">{l.deletedAt ? new Date(l.deletedAt).toLocaleDateString('en-IN', { day:'2-digit', month:'short', year:'numeric' }) : '—'}</td>
                    <td className="px-4 py-3 text-slate-400 text-xs">{l.deletedBy || '—'}</td>
                  </>) : (<>
                    <td className="px-4 py-3">
                      <span className={`badge text-[11px] ${sc.bg} ${sc.text}`}>{l.pipelineStage || 'COLD'}</span>
                    </td>
                    <td className="px-4 py-3">
                      <span className={`badge text-[11px] ${stc}`}>{l.status || '—'}</span>
                      {l.repliedAt ? <span className="badge text-[10px] font-bold bg-emerald-100 text-emerald-800 mt-1 block w-fit" title={`Replied ${new Date(l.repliedAt).toLocaleString('en-IN')} — see the Replies page`}>↩ Replied · {ago(l.repliedAt)}</span>
                        : l.autoReplyAt ? <span className="badge text-[10px] bg-amber-100 text-amber-800 mt-1 block w-fit" title="Only an automatic reply (out of office) came back — not a person">🤖 Auto-reply · {ago(l.autoReplyAt)}</span> : null}
                      <SuppressionBadges lead={l} className="mt-1 block" />
                    </td>
                    <td className="px-4 py-3">
                      {scores[l.id] ? (
                        <span className={`inline-flex items-center gap-1 text-xs font-bold px-2 py-0.5 rounded-full ${
                          scores[l.id].label === 'Hot'     ? 'bg-red-100 text-red-700' :
                          scores[l.id].label === 'Warm'    ? 'bg-amber-100 text-amber-700' :
                          scores[l.id].label === 'Engaged' ? 'bg-blue-100 text-blue-700' :
                                                             'bg-slate-100 text-slate-500'}`}>
                          {scores[l.id].label === 'Hot' ? '🔥' : scores[l.id].label === 'Warm' ? '🌡' : ''} {scores[l.id].score}
                        </span>
                      ) : (
                        <span className="text-slate-400 text-xs">{l.score || 0}</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-slate-500 text-xs">{l.opens||0}👁 {l.clicks||0}🖱</td>
                    <td className="px-4 py-3 text-slate-400 text-xs">{fmtDate(l.lastSent)}</td>
                  </>)}
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-1">
                      {showTrash ? (<>
                        <button className="p-1.5 rounded-lg hover:bg-green-50 text-green-500 transition-colors" title="Restore Lead" onClick={() => restoreLead(l.id)}>
                          <RotateCcw size={13} />
                        </button>
                        <button className="p-1.5 rounded-lg hover:bg-red-50 text-red-400 transition-colors" title="Delete Forever" onClick={() => permanentDelete(l.id)}>
                          <Trash2 size={13} />
                        </button>
                      </>) : (<>
                        <button className="p-1.5 rounded-lg hover:bg-blue-50 text-blue-500 transition-colors" title="Send Email" onClick={() => { setEmailLead(l); setEmailBody(''); setEmailSubject(''); setEmailOpen(true) }}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>
                        </button>
                        <button className="p-1.5 rounded-lg hover:bg-emerald-50 text-emerald-600 transition-colors disabled:opacity-30" title={l.phone ? `AI call ${l.phone}` : 'No phone number'} disabled={!l.phone || callingId === l.id} onClick={() => startCall(l)}>
                          <Phone size={14} />
                        </button>
                        <button className="p-1.5 rounded-lg hover:bg-green-50 text-green-500 transition-colors" title="Edit Lead" onClick={() => openEditLead(l)}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="m18.5 2.5 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                        </button>
                        <button
                          className="p-1.5 rounded-lg hover:bg-purple-50 text-purple-400 transition-colors disabled:opacity-40"
                          title={l.notes ? `Notes: ${l.notes.slice(0,80)}...` : 'AI Research — auto-generate personalization note'}
                          disabled={researchingId === l.id}
                          onClick={() => researchLead(l, leads)}
                        >
                          {researchingId === l.id
                            ? <svg className="animate-spin w-3.5 h-3.5" viewBox="0 0 24 24" fill="none"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/></svg>
                            : <span className="text-xs font-bold">{l.notes ? '📝' : '✦'}</span>
                          }
                        </button>
                        <select className="text-xs border border-slate-200 rounded-lg px-1.5 py-1 bg-white text-slate-600 hover:border-slate-300 transition-colors" value="" onChange={e => { if(e.target.value) changeStage(l.id, e.target.value) }}>
                          <option value="">Stage</option>
                          {PIPELINE_STAGES.map(s => <option key={s} value={s}>{s}</option>)}
                        </select>
                        <button className="p-1.5 rounded-lg hover:bg-amber-50 text-amber-500 transition-colors" title="Notes & Activity" onClick={() => openNotes(l)}>
                          <MessageSquare size={13} />
                        </button>
                        <button className="p-1.5 rounded-lg hover:bg-red-50 text-red-400 transition-colors" title="Move to Trash" onClick={() => deleteLead(l.id)}>
                          <Trash2 size={13} />
                        </button>
                      </>)}
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        </div>
        <div className="px-4 py-3 border-t border-slate-100 bg-slate-50 flex items-center justify-between flex-wrap gap-2">
          <span className="text-xs text-slate-500">
            {showTrash
              ? `Showing ${displayList.length === 0 ? 0 : page * PAGE_SIZE + 1}–${Math.min((page + 1) * PAGE_SIZE, displayList.length)} of ${displayList.length} trashed leads`
              : `Showing ${displayList.length === 0 ? 0 : page * PAGE_SIZE + 1}–${Math.min((page + 1) * PAGE_SIZE, displayList.length)} of ${displayList.length}${displayList.length !== activeLeads.length ? ' filtered' : ''} leads (total: ${activeLeads.length})${groupF ? ` in "${groupF}"` : ''}`
            }
          </span>
          {totalPages > 1 && (
            <div className="flex items-center gap-1.5">
              <button onClick={() => setPage(0)} disabled={page === 0}
                className="px-2 py-1 text-xs rounded-lg bg-white border border-slate-200 hover:border-slate-300 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">«</button>
              <button onClick={() => setPage(p => Math.max(0, p - 1))} disabled={page === 0}
                className="px-2.5 py-1 text-xs rounded-lg bg-white border border-slate-200 hover:border-slate-300 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">‹</button>
              <span className="text-xs font-semibold text-slate-700 px-2">Page {page + 1} of {totalPages}</span>
              <button onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))} disabled={page >= totalPages - 1}
                className="px-2.5 py-1 text-xs rounded-lg bg-white border border-slate-200 hover:border-slate-300 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">›</button>
              <button onClick={() => setPage(totalPages - 1)} disabled={page >= totalPages - 1}
                className="px-2 py-1 text-xs rounded-lg bg-white border border-slate-200 hover:border-slate-300 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">»</button>
            </div>
          )}
        </div>
      </div>

      {/* Add Lead Modal */}
      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="Add New Lead">
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input label="Full Name *" value={form.name} onChange={e => setForm({...form, name:e.target.value})} placeholder="John Doe" />
            <Input label="Email *" type="email" value={form.email} onChange={e => setForm({...form, email:e.target.value})} placeholder="john@company.com" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input label="Company" value={form.company} onChange={e => setForm({...form, company:e.target.value})} placeholder="Acme Corp" />
            <Input label="Phone" value={form.phone} onChange={e => setForm({...form, phone:e.target.value})} placeholder="+91 98765 43210" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Select label="Role" value={form.role} onChange={e => setForm({...form, role:e.target.value})}>
              {['GENERAL','FOUNDER','SALES','HR','CTO','CFO'].map(r => <option key={r}>{r}</option>)}
            </Select>
            <Select label="Pipeline Stage" value={form.pipelineStage} onChange={e => setForm({...form, pipelineStage:e.target.value})}>
              {PIPELINE_STAGES.slice(0,6).map(s => <option key={s}>{s}</option>)}
            </Select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input label="Category" value={form.category} onChange={e => setForm({...form, category:e.target.value})} placeholder="SaaS, E-commerce..." />
            <Input label="Tags (comma separated)" value={form.tags} onChange={e => setForm({...form, tags:e.target.value})} placeholder="VIP, Hot..." />
          </div>
          <Input label="Group" value={form.group} onChange={e => setForm({...form, group:e.target.value})} placeholder="Rubber Industries, Tech Startups..." />
          <Textarea label="Notes" value={form.notes} onChange={e => setForm({...form, notes:e.target.value})} placeholder="Any notes..." />
          <div className="flex justify-end gap-2 pt-2">
            <Btn variant="secondary" onClick={() => setAddOpen(false)}>Cancel</Btn>
            <Btn variant="primary" onClick={addLead}><Plus size={14} /> Add Lead</Btn>
          </div>
        </div>
      </Modal>

      {/* Edit Lead Modal */}
      <Modal open={editOpen} onClose={() => { setEditOpen(false); setEditLead(null); setForm({ name:'', email:'', company:'', phone:'', role:'GENERAL', category:'General', tags:'', notes:'', pipelineStage:'COLD', group:'' }) }} title={`Edit Lead — ${editLead?.name}`}>
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input label="Full Name *" value={form.name} onChange={e => setForm({...form, name:e.target.value})} placeholder="John Doe" />
            <Input label="Email *" type="email" value={form.email} onChange={e => setForm({...form, email:e.target.value})} placeholder="john@company.com" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input label="Company" value={form.company} onChange={e => setForm({...form, company:e.target.value})} placeholder="Acme Corp" />
            <Input label="Phone" value={form.phone} onChange={e => setForm({...form, phone:e.target.value})} placeholder="+91 98765 43210" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Select label="Role" value={form.role} onChange={e => setForm({...form, role:e.target.value})}>
              {['GENERAL','FOUNDER','SALES','HR','CTO','CFO'].map(r => <option key={r}>{r}</option>)}
            </Select>
            <Select label="Pipeline Stage" value={form.pipelineStage} onChange={e => setForm({...form, pipelineStage:e.target.value})}>
              {PIPELINE_STAGES.slice(0,6).map(s => <option key={s}>{s}</option>)}
            </Select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input label="Category" value={form.category} onChange={e => setForm({...form, category:e.target.value})} placeholder="SaaS, E-commerce..." />
            <Input label="Tags (comma separated)" value={form.tags} onChange={e => setForm({...form, tags:e.target.value})} placeholder="VIP, Hot..." />
          </div>
          <Input label="Group" value={form.group} onChange={e => setForm({...form, group:e.target.value})} placeholder="Rubber Industries, Tech Startups..." />
          <Textarea label="Notes" value={form.notes} onChange={e => setForm({...form, notes:e.target.value})} placeholder="Any notes..." />
          <div className="flex justify-end gap-2 pt-2">
            <Btn variant="secondary" onClick={() => { setEditOpen(false); setEditLead(null) }}>Cancel</Btn>
            <Btn variant="primary" onClick={updateLead}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                <path d="m18.5 2.5 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
              </svg>
              Update Lead
            </Btn>
          </div>
        </div>
      </Modal>

      {/* Import Modal */}
      <Modal open={importOpen} onClose={() => { setImportOpen(false); setCsvText(''); setGroupName('') }} title="Import CSV">
        <div className="space-y-4">
          <p className="text-sm text-slate-500">Columns: <code className="bg-slate-100 px-1.5 py-0.5 rounded text-emerald-700 text-xs">Name, Email</code> required. Optional: Company, Phone, Category, Tags</p>
          <div className="border-2 border-dashed border-slate-200 rounded-xl p-4 text-center hover:border-emerald-300 transition-colors">
            <Upload size={20} className="mx-auto mb-2 text-slate-400" />
            <p className="text-sm text-slate-500 mb-2">Upload a CSV file</p>
            <input
              type="file"
              accept=".csv,text/csv"
              className="text-xs text-slate-600 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-medium file:bg-emerald-50 file:text-emerald-700 hover:file:bg-emerald-100 cursor-pointer"
              onChange={e => {
                const file = e.target.files[0]
                if (!file) return
                const reader = new FileReader()
                reader.onload = ev => setCsvText(ev.target.result)
                reader.readAsText(file)
              }}
            />
          </div>
          <p className="text-xs text-slate-400 text-center">— or paste CSV below —</p>

          {/* Group selector */}
          <div className="space-y-2">
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wide">Group Name</label>
            {uniqueGroups.length > 0 && (
              <div className="flex items-center gap-2">
                <Users size={14} className="text-slate-400 flex-shrink-0" />
                <select
                  className="input flex-1 text-sm"
                  value={uniqueGroups.includes(groupName) ? groupName : ''}
                  onChange={e => setGroupName(e.target.value)}
                >
                  <option value="">— Select existing group —</option>
                  {uniqueGroups.map(g => (
                    <option key={g} value={g}>{g} ({activeLeads.filter(l => l.group === g).length} leads)</option>
                  ))}
                </select>
              </div>
            )}
            <div className="flex items-center gap-2">
              <Plus size={14} className="text-slate-400 flex-shrink-0" />
              <input
                className="input flex-1 text-sm"
                value={groupName}
                onChange={e => setGroupName(e.target.value)}
                placeholder={uniqueGroups.length > 0 ? 'Or type a new group name...' : 'e.g. Rubber Industries, Tech Startups...'}
              />
            </div>
            {groupName && (
              <p className="text-xs text-emerald-600 pl-5">
                ✓ Leads will be added to: <strong>"{groupName}"</strong>
                {uniqueGroups.includes(groupName) && <span className="text-blue-500 ml-1">(existing group — {activeLeads.filter(l => l.group === groupName).length} leads already)</span>}
              </p>
            )}
          </div>

          <Textarea label="" value={csvText} onChange={e => setCsvText(e.target.value)} placeholder={"Name,Email,Company,Phone,Category\nJohn Doe,john@acme.com,Acme Corp,,SaaS"} style={{ minHeight: 120 }} />
          <div className="flex justify-end gap-2">
            <Btn variant="secondary" onClick={() => { setImportOpen(false); setCsvText(''); setGroupName('') }}>Cancel</Btn>
            <Btn variant="primary" onClick={importCSV}><Upload size={14} /> Import</Btn>
          </div>
        </div>
      </Modal>

      {/* Email Modal */}
      <Modal open={emailOpen} onClose={() => setEmailOpen(false)} title={`Send Email — ${emailLead?.name}`} width="max-w-2xl">
        {emailLead && (
          <div className="space-y-4">
            <div className="flex items-center gap-3 p-3 bg-slate-50 rounded-lg">
              <div className="w-9 h-9 rounded-full bg-emerald-100 flex items-center justify-center text-sm font-bold text-emerald-700">{(emailLead.name||'?')[0]}</div>
              <div>
                <p className="font-semibold text-slate-900 text-sm">{emailLead.name}</p>
                <p className="text-xs text-slate-500 font-mono">{emailLead.email}</p>
              </div>
              <span className={`badge ml-auto text-xs ${STAGE_COLORS[emailLead.pipelineStage]?.bg} ${STAGE_COLORS[emailLead.pipelineStage]?.text}`}>{emailLead.pipelineStage}</span>
            </div>
            <Input label="Subject" value={emailSubject} onChange={e => setEmailSubject(e.target.value)} placeholder="Quick idea for your company..." />
            <Textarea label="Email Body" value={emailBody} onChange={e => setEmailBody(e.target.value)} placeholder="Write your email or click Generate AI..." style={{ minHeight: 160 }} />
            <div className="flex justify-between items-center pt-2">
              <Btn variant="secondary" onClick={generateEmail} disabled={genLoading}>
                {genLoading ? <><svg className="animate-spin w-3 h-3" viewBox="0 0 24 24" fill="none"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/></svg> Generating...</> : '✦ Generate AI'}
              </Btn>
              <div className="flex gap-2">
                <Btn variant="secondary" onClick={() => setEmailOpen(false)}>Cancel</Btn>
                <Btn variant="primary" onClick={sendEmail} disabled={sendLoading}>
                  {sendLoading ? 'Sending...' : '✉ Send Email'}
                </Btn>
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* Notes & Activity Modal */}
      <Modal open={notesOpen} onClose={() => setNotesOpen(false)} title={`Notes — ${notesLead?.name || ''}`} width="max-w-lg">
        <div className="space-y-4">
          {/* Lead summary */}
          {notesLead && (
            <div className="flex items-center gap-3 p-3 bg-slate-50 rounded-xl">
              <div className="w-9 h-9 rounded-full bg-indigo-100 flex items-center justify-center text-sm font-bold text-indigo-700">{(notesLead.name||'?')[0]}</div>
              <div className="flex-1 min-w-0">
                <p className="font-semibold text-slate-900 text-sm">{notesLead.name}</p>
                <p className="text-xs text-slate-400 truncate">{notesLead.company} · {notesLead.pipelineStage}</p>
              </div>
            </div>
          )}
          {/* Add note */}
          <div className="flex gap-2">
            <textarea className="flex-1 border border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300 resize-none"
              rows={2} value={noteText} onChange={e => setNoteText(e.target.value)}
              placeholder="Add a note… e.g. 'Spoke to John, interested in ERP module. Follow up next week.'"
              onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) addNote() }}/>
            <Btn variant="primary" onClick={addNote} disabled={notesSaving || !noteText.trim()}>
              {notesSaving ? '…' : 'Add'}
            </Btn>
          </div>
          {/* Notes list */}
          <div className="space-y-2 max-h-72 overflow-y-auto">
            {notesList.length === 0 ? (
              <p className="text-center text-slate-400 text-sm py-6">No notes yet. Add your first note above.</p>
            ) : notesList.map(note => (
              <div key={note.id} className="flex gap-3 p-3 bg-slate-50 rounded-xl group">
                <div className="w-6 h-6 rounded-full bg-indigo-100 flex items-center justify-center text-xs font-bold text-indigo-600 flex-shrink-0 mt-0.5">
                  {note.note_type === 'call' ? '📞' : note.note_type === 'meeting' ? '🤝' : '📝'}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-slate-800 whitespace-pre-wrap">{note.content}</p>
                  <p className="text-xs text-slate-400 mt-1">{new Date(parseInt(note.created_at)).toLocaleString('en-IN')}</p>
                </div>
                <button onClick={() => deleteNote(note.id)}
                  className="opacity-0 group-hover:opacity-100 transition-opacity text-slate-300 hover:text-red-400 flex-shrink-0">
                  <Trash2 size={12}/>
                </button>
              </div>
            ))}
          </div>
        </div>
      </Modal>
    </div>
  )
}
