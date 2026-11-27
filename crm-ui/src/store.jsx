// Global state — simple React context + localStorage
import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react'
import { toast } from './components/ui'

const CRMContext = createContext(null)

// This browser tab's id. The server merges every save lead by lead (api/_leadstore.js) and uses the id
// to tell "this tab's own earlier edit" from "changed somewhere else".
const CLIENT_ID = 'tab_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10)

const load = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) || fallback } catch { return fallback }
}

// The browser copy is only a start-up cache — the server holds the real data. A big lead list does not
// fit in the browser's storage (about 5 MB); that must never break the page. When it does not fit, the
// old copy is removed (so a stale list is not shown next time) and the app simply loads from the server.
const cache = (key, value) => {
  try { localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value)) }
  catch { try { localStorage.removeItem(key) } catch { /* storage unavailable */ } }
}

export function CRMProvider({ children }) {
  const [leads,      setLeads]      = useState(() => load('crm_leads', []))
  const [clients,    setClients]    = useState(() => load('crm_clients', []))
  const [deals,      setDeals]      = useState(() => load('crm_deals', []))
  const [profiles,   setProfiles]   = useState(() => load('crm_profiles', []))
  const [settings,   setSettings]   = useState(() => load('crm_settings', {}))
  const [activity,   setActivity]   = useState(() => load('crm_activity', []))
  const [gmailStatus,setGmailStatus]= useState({ connected: false, email: null })
  const saveTimerRef = useRef(null)
  const saveWarnRef  = useRef(0)   // last time we told the user a save failed
  // The lead-list revision this tab last LOADED. Sent with every save so the server knows which leads
  // this tab has never seen (and must not delete). Only a load changes it — never a save.
  const leadsRevRef  = useRef(Number(localStorage.getItem('crm_leads_rev')) || 0)
  const reloadRef    = useRef(null)
  // false until this tab has loaded the real list from the server. Until then the lead list on screen is
  // only the browser's start-up copy (possibly empty or old) and is never sent to the server.
  const loadedRef    = useRef(false)
  const lastMergeReloadRef = useRef(0)

  // Admin "view as user" — stored in localStorage, never touches another user's localStorage cache
  const viewAsRef = useRef(localStorage.getItem('crm_viewAs') || '')
  const [viewAs,   setViewAsState]  = useState(viewAsRef.current)
  const setViewAs = useCallback((userId) => {
    viewAsRef.current = userId
    setViewAsState(userId)
    if (userId) localStorage.setItem('crm_viewAs', userId)
    else localStorage.removeItem('crm_viewAs')
  }, [])

  // Every save goes to the account whose data is on screen. While an admin is "viewing as" someone,
  // the screen holds THAT user's leads/clients/deals/profiles — saving without viewAs wrote them over
  // the admin's own data. The server only honours viewAs for an admin session.
  const postSave = async (body) => {
    const token = localStorage.getItem('crm_token') || ''
    const va    = viewAsRef.current
    const url   = '/api/crm?type=save' + (va ? `&viewAs=${encodeURIComponent(va)}` : '')
    const res   = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify(body.leads !== undefined && loadedRef.current ? { ...body, baseRev: leadsRevRef.current, clientId: CLIENT_ID } : { ...body, leads: undefined }),
    })
    if (!res.ok) {
      // The server now answers 500 when the database refused the write (it used to say "success").
      // Tell the user — at most once every 30 s so a long outage doesn't spam toasts.
      const now = Date.now()
      if (now - saveWarnRef.current > 30000) {
        saveWarnRef.current = now
        toast('Could not save your changes (server problem) — nothing was overwritten. Please try again in a moment.', 'error')
      }
      throw new Error(`save refused (HTTP ${res.status})`)
    }
    // The server kept something this tab did not have: leads added elsewhere after this tab loaded
    // (an import in another tab…), a newer version of a lead, or a deletion. Nothing was lost on the
    // server; refresh this tab so the screen shows the real, current list.
    const out = await res.json().catch(() => ({}))
    const m = out.merge
    if (m && (m.keptUnseen || m.keptNewer || m.droppedDeleted) && Date.now() - lastMergeReloadRef.current > 3000) {
      lastMergeReloadRef.current = Date.now()
      const parts = []
      if (m.keptUnseen)     parts.push(`${m.keptUnseen} lead(s) added or changed elsewhere were kept`)
      if (m.keptNewer)      parts.push(`${m.keptNewer} lead(s) had a newer version on the server — the newer one was kept`)
      if (m.droppedDeleted) parts.push(`${m.droppedDeleted} lead(s) deleted elsewhere stayed deleted`)
      toast(`This tab was out of date: ${parts.join('; ')}. Refreshing the list…`, 'info')
      reloadRef.current && reloadRef.current()
    }
    return out
  }

  // Refs so push/save callbacks always read the LATEST state (avoids stale closure bug)
  const leadsRef    = useRef(leads)
  const clientsRef  = useRef(clients)
  const dealsRef    = useRef(deals)
  const profilesRef = useRef(profiles)
  const settingsRef = useRef(settings)
  const activityRef = useRef(activity)

  // Keep refs in sync with state
  useEffect(() => { leadsRef.current    = leads;    cache('crm_leads',    leads)    }, [leads])
  useEffect(() => { clientsRef.current  = clients;  cache('crm_clients',  clients)  }, [clients])
  useEffect(() => { dealsRef.current    = deals;    cache('crm_deals',    deals)    }, [deals])
  useEffect(() => { profilesRef.current = profiles; cache('crm_profiles', profiles) }, [profiles])
  useEffect(() => { settingsRef.current = settings; cache('crm_settings', settings) }, [settings])
  useEffect(() => { activityRef.current = activity; cache('crm_activity', activity.slice(-200)) }, [activity])

  // Helper: build the payload from refs (always current)
  function buildPayload() {
    return {
      leads:    leadsRef.current,
      clients:  clientsRef.current,
      deals:    dealsRef.current,
      profiles: profilesRef.current,
      settings: settingsRef.current,
      activity: activityRef.current.slice(-200),
    }
  }

  const pushToRedis = useCallback(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = setTimeout(async () => {
      try {
        await postSave(buildPayload())
        console.log('✅ Data saved to database')
      } catch(e) { console.warn('❌ Database sync failed:', e) }
    }, 500)
  }, []) // no deps — reads from refs, always current

  // Immediate save without debounce - for critical operations
  const saveNow = useCallback(async () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    try {
      await postSave(buildPayload())
      console.log('✅ Data saved immediately to database')
    } catch(e) { console.warn('❌ Database sync failed:', e) }
  }, []) // no deps — reads from refs, always current

  // Save with explicit new leads array — bypasses all state/ref timing issues.
  // Use this whenever you call setLeads() and need the save to reflect the NEW data immediately.
  const saveLeads = useCallback(async (newLeads) => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    // Update ref and localStorage right now, before the useEffect fires
    leadsRef.current = newLeads
    cache('crm_leads', newLeads)
    try {
      await postSave({
        leads:    newLeads,
        clients:  clientsRef.current,
        deals:    dealsRef.current,
        profiles: profilesRef.current,
        settings: settingsRef.current,
        activity: activityRef.current.slice(-200),
      })
      console.log('✅ Leads saved to database')
    } catch(e) { console.warn('❌ Database sync failed:', e) }
  }, []) // no deps — newLeads passed explicitly, rest read from refs

  const logActivity = useCallback((msg) => {
    setActivity(prev => [...prev, { time: Date.now(), msg }].slice(-200))
  }, [])

  const loadFromRedis = useCallback(async (overrideViewAs) => {
    try {
      const token = localStorage.getItem('crm_token') || ''
      // overrideViewAs lets callers pass the value directly (avoids async state lag)
      const va    = overrideViewAs !== undefined ? overrideViewAs : viewAsRef.current
      const url   = va ? `/api/crm?type=load&viewAs=${encodeURIComponent(va)}` : '/api/crm?type=load'
      const res   = await fetch(url, { headers: { 'Authorization': `Bearer ${token}` } })
      if (!res.ok) return
      const data = await res.json()

      // Always overwrite from server — never fall back to localStorage.
      // localStorage is only the initial render cache; server is always authoritative.
      if (typeof data.leadsRev === 'number') { leadsRevRef.current = data.leadsRev; try { localStorage.setItem('crm_leads_rev', String(data.leadsRev)) } catch { /* cache only */ } }
      leadsRef.current = data.leads || []
      loadedRef.current = true
      setLeads(data.leads    || [])
      setClients(data.clients || [])
      setDeals(data.deals    || [])
      setProfiles(data.profiles || [])
      if (Object.keys(data.settings || {}).length) {
        // Server returns the shared key from crm:apikey — use it.
        // Only fall back to localStorage if the server didn't return one (e.g. first-run).
        const localKey = load('crm_settings', {}).openaiKey
        const key = data.settings.openaiKey || localKey
        setSettings({ ...data.settings, ...(key ? { openaiKey: key } : {}) })
      }
      if (data.activity?.length) setActivity(data.activity)

      console.log('✅ Data loaded from database:', { leads: data.leads?.length || 0, clients: data.clients?.length || 0, deals: data.deals?.length || 0, viewAs: va || 'self' })
    } catch(e) { console.warn('❌ Database load failed:', e) }
  }, [])

  reloadRef.current = loadFromRedis

  const checkGmailStatus = useCallback(async () => {
    try {
      const r = await fetch('/api/ops?type=gmail-status')
      if (r.ok) setGmailStatus(await r.json())
    } catch(e) { setGmailStatus({ connected: false, email: null }) }
  }, [])

  return (
    <CRMContext.Provider value={{
      leads, setLeads, clients, setClients, deals, setDeals,
      profiles, setProfiles, settings, setSettings, activity, setActivity,
      gmailStatus, setGmailStatus, logActivity, pushToRedis, saveNow, saveLeads, loadFromRedis, checkGmailStatus,
      viewAs, setViewAs,
    }}>
      {children}
    </CRMContext.Provider>
  )
}

export const useCRM = () => useContext(CRMContext)
