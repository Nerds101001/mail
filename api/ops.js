// api/ops.js — Unified ops endpoint with improved tracking
// GET /api/ops?type=tasks                    → daily task list
// GET /api/ops?type=reminder                 → send morning digest email
// GET /api/ops?type=tracking&ids=            → open/click stats (optimized)
// GET /api/ops?type=events&leadId=           → detailed tracking events for one lead
// GET /api/ops?type=all-sends                → all campaign_leads rows with campaign names + tracking stats
// GET /api/ops?type=gmail-status             → Gmail connection status
// GET /api/ops?type=verify-email&email=      → MX DNS check (free, no API)
// POST /api/ops?type=deliverability          → pre-send spam/quality score
// GET /api/ops?type=lead-scores&ids=         → lead scores from tracking events
// GET /api/ops?type=best-variant&campaignId= → best performing variant index

const dns        = require("dns").promises;
const { get, set, del, getTrackingStats, getTrackingEvents, ensureTable } = require("./_redis");
const { getSql } = require("./_db");
const nodemailer = require("nodemailer");
const { internalFetch } = require("./_internal");
const { optIn, listOptOuts, isOptedOut, ensureOptOutTable, isAdminSession } = require("./_optout");
const { isSendable } = require("./_sendable");
const leadstore = require("./_leadstore");
const { addHold } = require("./_suppression");

async function safeGet(key, fallback) {
  try { const v = await get(key); return v ? JSON.parse(v) : fallback; } catch(e) { return fallback; }
}

async function getUserIdFromToken(token) {
  if (!token) return "admin";
  if (/^sess_\d+_[a-z0-9]+$/.test(token) && token.length < 40) return "admin";
  try {
    const sql = getSql();
    const rows = await sql`SELECT user_id FROM sessions WHERE token = ${token} AND expires_at > ${Date.now()} LIMIT 1`;
    return rows[0]?.user_id || "admin";
  } catch { return "admin"; }
}

function ns(key, userId) {
  if (!userId || userId === "admin") return key;
  return `${key}:${userId}`;
}

function daysDiff(d)  { if(!d) return null; return Math.ceil((new Date(d)-Date.now())/86400000); }
function daysSince(d) { if(!d) return null; return Math.floor((Date.now()-new Date(d))/86400000); }

module.exports = async (req, res) => {
  if (req.method === "OPTIONS") return res.status(200).end();
  const { type, ids, leadId } = req.query;

  // Resolve calling user from Authorization header or token query param
  const token = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
  let userId = await getUserIdFromToken(token);

  // Admin can view any user's data by passing ?viewAs=userId
  if (userId === "admin" && req.query.viewAs && req.query.viewAs !== "admin") {
    userId = req.query.viewAs;
  }

  // ── CLIENT ERROR REPORT ────────────────────────────────────────────────
  // Sent by the UI's ErrorBoundary when a page crashes, so a "blank page" report can
  // be traced to the real exception (grep pm2 logs for CLIENT-ERROR). Needs a real
  // session; capped per user so it can't flood the logs.
  if (type === "client-error" && req.method === "POST") {
    const uid = await require("./_signature").sessionUserId(token);
    if (!uid) return res.status(401).json({ ok: false });
    const bucket = (global.__clientErrBuckets ||= new Map());
    const hour   = Math.floor(Date.now() / 3600000);
    const b      = bucket.get(uid);
    const count  = b && b.hour === hour ? b.n + 1 : 1;
    bucket.set(uid, { hour, n: count });
    if (count > 20) return res.status(429).json({ ok: false });
    const clip = (v, n) => String(v ?? "").slice(0, n);
    console.error("🖥️ [CLIENT-ERROR]", JSON.stringify({
      user: uid, scope: clip(req.body?.scope, 10), url: clip(req.body?.url, 200),
      viewport: clip(req.body?.viewport, 20), ua: clip(req.headers["user-agent"], 160),
      message: clip(req.body?.message, 500), stack: clip(req.body?.stack, 3000), componentStack: clip(req.body?.componentStack, 1500),
    }));
    return res.json({ ok: true });
  }

  // ── EMAIL SIGNATURE (upload / preview / on-off / remove) ──────────────
  // Has its own strict session check — see _signature.js handleRequest.
  if (type === "signature") return require("./_signature").handleRequest(req, res);

  // ── TRACKING STATS ─────────────────────────────────────────────────────
  // With campaignId: per-campaign counts from tracking_events (accurate)
  // Without campaignId: cumulative from simple_tracking (fallback/dashboard use)
  if (type === "tracking") {
    try {
      if (!ids) return res.json({});
      const leadIds    = ids.split(",").filter(Boolean);
      const campaignId = req.query.campaignId || null;

      if (campaignId) {
        await ensureTable();
        const sql = getSql();
        const rows = await sql`
          SELECT lead_id,
            COUNT(*) FILTER (WHERE event_type = 'open'  AND (is_bot IS NOT TRUE)) AS opens,
            COUNT(*) FILTER (WHERE event_type = 'click' AND (is_bot IS NOT TRUE)) AS clicks
          FROM tracking_events
          WHERE lead_id = ANY(${leadIds}) AND campaign_id = ${campaignId}
          GROUP BY lead_id
        `;
        const stats = {};
        rows.forEach(r => { stats[r.lead_id] = { opens: parseInt(r.opens)||0, clicks: parseInt(r.clicks)||0 }; });
        leadIds.forEach(id => { if (!stats[id]) stats[id] = { opens: 0, clicks: 0 }; });
        return res.json(stats);
      }

      const stats = await getTrackingStats(leadIds);
      return res.json(stats);
    } catch(e) {
      console.error(`❌ [OPS TRACKING ERROR]:`, e.message);
      return res.status(500).json({ error: "Failed to fetch tracking stats", details: e.message });
    }
  }

  // ── TRACKING EVENTS (detailed log with better error handling) ────────
  if (type === "events") {
    try {
      if (!leadId) return res.json({ events: [], error: "Missing leadId parameter" });
      const campaignId = req.query.campaignId || null;
      console.log(`📋 [TRACKING EVENTS] Fetching events for lead ${leadId} campaign ${campaignId||'all'}`);
      const events = await getTrackingEvents(leadId, campaignId, 100);
      console.log(`✅ [TRACKING EVENTS] Found ${events.length} events`);
      return res.json({ events });
    } catch(e) {
      console.error(`❌ [TRACKING EVENTS ERROR] Lead ${leadId}:`, e.message);
      return res.json({ events: [], error: e.message });
    }
  }

  // ── ALL SENDS (full campaign_leads view for Tracking page) ───────────
  if (type === "all-sends") {
    try {
      // ensureTable creates tracking_events (with campaign_id column) + all indexes.
      // Must run BEFORE the subqueries below reference tracking_events.
      await ensureTable();

      const sql = getSql();
      const campFilter = req.query.campaign || null;
      const rowLimit   = Math.min(parseInt(req.query.limit) || 1000, 2000);

      // Ensure app tables exist (safe no-ops if already created)
      await sql`CREATE TABLE IF NOT EXISTS campaigns (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, created_at BIGINT, target TEXT, sender TEXT, total_sent INT DEFAULT 0, total_failed INT DEFAULT 0, total_skipped INT DEFAULT 0, stats JSONB DEFAULT '{}', brief JSONB DEFAULT '{}', variants JSONB DEFAULT '[]')`.catch(()=>{});
      await sql`CREATE TABLE IF NOT EXISTS campaign_leads (id SERIAL PRIMARY KEY, campaign_id TEXT, user_id TEXT, lead_id TEXT, lead_name TEXT, lead_email TEXT, lead_company TEXT, status TEXT DEFAULT 'sent', subject TEXT, body TEXT, sent_at BIGINT, variant_index INT DEFAULT 0)`.catch(()=>{});
      await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS failure_reason TEXT`.catch(()=>{});
      await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS message_id TEXT`.catch(()=>{});

      // Opens/clicks from tracking_events joined on BOTH lead_id AND campaign_id.
      // simple_tracking was cumulative per lead — it bled old opens into every new
      // send row. tracking_events is scoped per-send so counts are accurate.
      // Non-admin users only see their own sends; admin sees all
      const isAdmin = userId === "admin";

      const [sends, campaigns] = await Promise.all([
        campFilter
          ? isAdmin
            ? sql`
                SELECT cl.id, cl.campaign_id, cl.lead_id, cl.lead_name, cl.lead_email,
                       cl.lead_company, cl.status, cl.subject, cl.sent_at, cl.variant_index,
                       COALESCE(c.name,'Unknown Campaign') as campaign_name,
                       COUNT(te.id) FILTER (WHERE te.event_type = 'open'  AND (te.is_bot IS NOT TRUE)) AS opens,
                       COUNT(te.id) FILTER (WHERE te.event_type = 'click' AND (te.is_bot IS NOT TRUE)) AS clicks
                FROM campaign_leads cl
                LEFT JOIN campaigns c ON c.id = cl.campaign_id
                LEFT JOIN tracking_events te ON te.lead_id = cl.lead_id AND te.campaign_id = cl.campaign_id
                WHERE cl.campaign_id=${campFilter}
                GROUP BY cl.id, cl.campaign_id, cl.lead_id, cl.lead_name, cl.lead_email,
                         cl.lead_company, cl.status, cl.subject, cl.sent_at, cl.variant_index, c.name
                ORDER BY cl.sent_at DESC NULLS LAST LIMIT ${rowLimit}
              `
            : sql`
                SELECT cl.id, cl.campaign_id, cl.lead_id, cl.lead_name, cl.lead_email,
                       cl.lead_company, cl.status, cl.subject, cl.sent_at, cl.variant_index,
                       COALESCE(c.name,'Unknown Campaign') as campaign_name,
                       COUNT(te.id) FILTER (WHERE te.event_type = 'open'  AND (te.is_bot IS NOT TRUE)) AS opens,
                       COUNT(te.id) FILTER (WHERE te.event_type = 'click' AND (te.is_bot IS NOT TRUE)) AS clicks
                FROM campaign_leads cl
                LEFT JOIN campaigns c ON c.id = cl.campaign_id
                LEFT JOIN tracking_events te ON te.lead_id = cl.lead_id AND te.campaign_id = cl.campaign_id
                WHERE cl.campaign_id=${campFilter} AND cl.user_id=${userId}
                GROUP BY cl.id, cl.campaign_id, cl.lead_id, cl.lead_name, cl.lead_email,
                         cl.lead_company, cl.status, cl.subject, cl.sent_at, cl.variant_index, c.name
                ORDER BY cl.sent_at DESC NULLS LAST LIMIT ${rowLimit}
              `
          : isAdmin
            ? sql`
                SELECT cl.id, cl.campaign_id, cl.lead_id, cl.lead_name, cl.lead_email,
                       cl.lead_company, cl.status, cl.subject, cl.sent_at, cl.variant_index,
                       COALESCE(c.name,'Unknown Campaign') as campaign_name,
                       COUNT(te.id) FILTER (WHERE te.event_type = 'open'  AND (te.is_bot IS NOT TRUE)) AS opens,
                       COUNT(te.id) FILTER (WHERE te.event_type = 'click' AND (te.is_bot IS NOT TRUE)) AS clicks
                FROM campaign_leads cl
                LEFT JOIN campaigns c ON c.id = cl.campaign_id
                LEFT JOIN tracking_events te ON te.lead_id = cl.lead_id AND te.campaign_id = cl.campaign_id
                GROUP BY cl.id, cl.campaign_id, cl.lead_id, cl.lead_name, cl.lead_email,
                         cl.lead_company, cl.status, cl.subject, cl.sent_at, cl.variant_index, c.name
                ORDER BY cl.sent_at DESC NULLS LAST LIMIT ${rowLimit}
              `
            : sql`
                SELECT cl.id, cl.campaign_id, cl.lead_id, cl.lead_name, cl.lead_email,
                       cl.lead_company, cl.status, cl.subject, cl.sent_at, cl.variant_index,
                       COALESCE(c.name,'Unknown Campaign') as campaign_name,
                       COUNT(te.id) FILTER (WHERE te.event_type = 'open'  AND (te.is_bot IS NOT TRUE)) AS opens,
                       COUNT(te.id) FILTER (WHERE te.event_type = 'click' AND (te.is_bot IS NOT TRUE)) AS clicks
                FROM campaign_leads cl
                LEFT JOIN campaigns c ON c.id = cl.campaign_id
                LEFT JOIN tracking_events te ON te.lead_id = cl.lead_id AND te.campaign_id = cl.campaign_id
                WHERE cl.user_id=${userId}
                GROUP BY cl.id, cl.campaign_id, cl.lead_id, cl.lead_name, cl.lead_email,
                         cl.lead_company, cl.status, cl.subject, cl.sent_at, cl.variant_index, c.name
                ORDER BY cl.sent_at DESC NULLS LAST LIMIT ${rowLimit}
              `,
        // Campaigns dropdown — only show campaigns belonging to this user
        isAdmin
          ? sql`SELECT id, name, created_at FROM campaigns ORDER BY created_at DESC LIMIT 200`
          : sql`SELECT id, name, created_at FROM campaigns WHERE user_id=${userId} ORDER BY created_at DESC LIMIT 200`,
      ]);

      return res.json({
        sends: sends.map(s => ({ ...s, opens: parseInt(s.opens)||0, clicks: parseInt(s.clicks)||0 })),
        campaigns,
      });
    } catch(e) {
      console.error("[ALL-SENDS]", e.message);
      return res.status(500).json({ error: e.message });
    }
  }

  // ── GMAIL STATUS ──────────────────────────────────────────────────────
  if (type === "gmail-status") {
    try {
      const profilesKey = userId === "admin" ? "crm:profiles" : `crm:profiles:${userId}`;
      const profilesRaw = await get(profilesKey);
      const crmProfiles = profilesRaw ? JSON.parse(profilesRaw) : [];
      const gmailAccounts = crmProfiles.filter(p => p.type === 'gmail');
      if (gmailAccounts.length > 0) {
        return res.json({ connected: true, email: gmailAccounts[0].email, accounts: gmailAccounts });
      }
      // Legacy fallback (admin only)
      if (userId === "admin") {
        const email = await get("gmail:email");
        const expiresAt = parseInt(await get("gmail:expires_at")||"0");
        return res.json({ connected: !!email, email: email||null, tokenExpired: expiresAt>0&&Date.now()>expiresAt, accounts: email ? [{ email, user: email, active: true }] : [] });
      }
      return res.json({ connected: false, email: null, accounts: [] });
    } catch(e) { return res.json({ connected: false, email: null, accounts: [] }); }
  }

  // ── DAILY TASKS ───────────────────────────────────────────────────────
  if (type === "tasks") {
    const [leads, clients, deals] = await Promise.all([
      safeGet(ns("crm:leads",   userId), []),
      safeGet(ns("crm:clients", userId), []),
      safeGet(ns("crm:deals",   userId), []),
    ]);
    const tasks = [];
    const today = new Date().toDateString();

    // Hot leads: use pipelineStage (synced from tracking on CRM load — reliable)
    leads.filter(l => l.pipelineStage === "HOT" && !["REPLIED","WON","LOST","UNSUBSCRIBED"].includes(l.pipelineStage))
      .forEach(l => tasks.push({ priority:"HIGH", type:"CALL", icon:"🔥", title:`Call hot lead: ${l.name}`, detail:`${l.company||l.email} — pipeline stage: HOT`, email:l.email, name:l.name }));

    // Follow-ups: sent 2+ days ago, no reply
    leads.filter(l => l.status === "SENT" && daysSince(l.lastSent) >= 2)
      .forEach(l => tasks.push({ priority:"MEDIUM", type:"FOLLOWUP", icon:"📧", title:`Follow up: ${l.name}`, detail:`Sent ${daysSince(l.lastSent)} days ago — no reply yet`, email:l.email, name:l.name }));

    // Demos today
    deals.filter(d => d.type === "DEMO" && d.demoDate && new Date(d.demoDate).toDateString() === today)
      .forEach(d => tasks.push({ priority:"HIGH", type:"DEMO", icon:"📞", title:`Demo today: ${d.clientName||d.leadName}`, detail:`${d.demoTime||"Time TBD"}`, name:d.clientName||d.leadName }));

    // Renewals coming up
    clients.filter(c => c.renewalDate && daysDiff(c.renewalDate) !== null && daysDiff(c.renewalDate) <= 30 && daysDiff(c.renewalDate) >= 0)
      .forEach(c => tasks.push({ priority: daysDiff(c.renewalDate) <= 7 ? "HIGH" : "MEDIUM", type:"RENEWAL", icon:"🔄", title:`Renewal due: ${c.name}`, detail:`${c.software||""} — ${daysDiff(c.renewalDate)} days left`, email:c.email, name:c.name }));

    // Overdue payments
    clients.filter(c => c.paymentStatus === "OVERDUE")
      .forEach(c => tasks.push({ priority:"HIGH", type:"PAYMENT", icon:"💰", title:`Overdue payment: ${c.name}`, detail:`${c.software||""} — ₹${c.amount||0}`, email:c.email, name:c.name }));

    tasks.sort((a,b) => ({HIGH:0,MEDIUM:1,LOW:2}[a.priority] - {HIGH:0,MEDIUM:1,LOW:2}[b.priority]));
    return res.json({ tasks, generatedAt: new Date().toISOString(), counts:{ total:tasks.length, high:tasks.filter(t=>t.priority==="HIGH").length } });
  }

  // ── SEND REMINDER ─────────────────────────────────────────────────────
  if (type === "reminder") {
    const [leads, clients, deals, profiles] = await Promise.all([
      safeGet(ns("crm:leads",    userId), []),
      safeGet(ns("crm:clients",  userId), []),
      safeGet(ns("crm:deals",    userId), []),
      safeGet(ns("crm:profiles", userId), []),
    ]);
    const today = new Date().toDateString();
    const hotLeads = leads.filter(l => l.pipelineStage === "HOT" && !["WON","LOST","UNSUBSCRIBED"].includes(l.pipelineStage));
    const followups     = leads.filter(l=>l.status==="SENT"&&daysSince(l.lastSent)>=2);
    const demosToday    = deals.filter(d=>d.type==="DEMO"&&d.demoDate&&new Date(d.demoDate).toDateString()===today);
    const renewalsSoon  = clients.filter(c=>c.renewalDate&&daysDiff(c.renewalDate)!==null&&daysDiff(c.renewalDate)<=30&&daysDiff(c.renewalDate)>=0);
    const overduePayments = clients.filter(c=>c.paymentStatus==="OVERDUE");

    const smtpProfile = profiles.find(p=>p.type==="smtp"&&p.active);
    if (!smtpProfile) return res.json({ ok: false, reason: "No active SMTP profile" });

    const appUrl = process.env.APP_URL || "https://enginerdsmail.vercel.app";
    const row = (icon,title,detail) => `<tr style="border-bottom:1px solid #f0f0f0;"><td style="padding:8px 4px;width:28px;">${icon}</td><td style="padding:8px 4px;font-weight:600;color:#111;">${title}</td><td style="padding:8px 4px;color:#666;">${detail}</td></tr>`;
    const section = (title,color,items,fn) => !items.length?"":`<div style="margin-bottom:24px;"><h3 style="font-size:14px;font-weight:700;color:${color};margin:0 0 10px;text-transform:uppercase;">${title} (${items.length})</h3><table style="width:100%;border-collapse:collapse;font-size:13px;">${items.map(fn).join("")}</table></div>`;

    const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,sans-serif;">
<div style="max-width:600px;margin:0 auto;padding:24px 16px;">
  <div style="background:#0a0b0d;border-radius:8px 8px 0 0;padding:20px 24px;"><div style="font-family:monospace;font-size:14px;font-weight:700;color:#00e5a0;letter-spacing:2px;">ENGINERDS CRM — Daily Digest</div></div>
  <div style="background:#fff;border-radius:0 0 8px 8px;padding:24px;">
    <h2 style="font-size:18px;margin:0 0 4px;">Good morning! 👋</h2>
    <p style="font-size:13px;color:#666;margin:0 0 24px;">${new Date().toLocaleDateString("en-IN",{weekday:"long",year:"numeric",month:"long",day:"numeric"})}</p>
    <div style="display:flex;gap:12px;margin-bottom:24px;flex-wrap:wrap;">
      ${[["🔥",hotLeads.length,"Hot Leads","#fff8e1","#f59e0b"],["📞",demosToday.length,"Demos Today","#dcfce7","#16a34a"],["🔄",renewalsSoon.length,"Renewals","#fef3c7","#d97706"],["💰",overduePayments.length,"Overdue","#fee2e2","#dc2626"]]
        .map(([icon,n,label,bg,color])=>`<div style="flex:1;min-width:100px;background:${bg};border-radius:8px;padding:14px;text-align:center;"><div style="font-size:24px;font-weight:700;color:${color};">${n}</div><div style="font-size:11px;color:${color};text-transform:uppercase;">${label}</div></div>`).join("")}
    </div>
    ${section("🔥 Hot Leads","#dc2626",hotLeads,l=>row("🔥",l.name,`${l.company||l.email} — ${l.opens||0} opens`))}
    ${section("📞 Demos Today","#7c3aed",demosToday,d=>row("📞",d.clientName||d.leadName,d.demoTime||"Time TBD"))}
    ${section("🔄 Renewals Due","#d97706",renewalsSoon,c=>row("🔄",c.name,`${c.software||""} — ${daysDiff(c.renewalDate)} days`))}
    ${section("💰 Overdue Payments","#dc2626",overduePayments,c=>row("💰",c.name,`₹${c.amount||0} pending`))}
    ${section("📧 Follow-ups","#0284c7",followups.slice(0,10),l=>row("📧",l.name,`Sent ${daysSince(l.lastSent)} days ago`))}
    <div style="margin-top:24px;text-align:center;"><a href="${appUrl}" style="background:#00e5a0;color:#000;padding:12px 28px;border-radius:6px;font-weight:700;text-decoration:none;font-size:14px;">Open CRM →</a></div>
  </div>
</div></body></html>`;

    const transporter = nodemailer.createTransport({ host:smtpProfile.host, port:parseInt(smtpProfile.port), secure:!!smtpProfile.secure, auth:{user:smtpProfile.user,pass:smtpProfile.pass}, tls:{rejectUnauthorized:false} });
    await transporter.sendMail({ from:`"Enginerds CRM" <${smtpProfile.user}>`, to:"contact@enginerds.in", subject:`📋 Daily Digest — ${hotLeads.length} hot leads, ${demosToday.length} demos today`, html });
    return res.json({ ok: true });
  }

  // ── AI EMAIL GENERATION ───────────────────────────────────────────────
  if (type === "generate-ai" && req.method === "POST") {
    try {
      const { name, company, role, category, apiKey: bodyKey, customPrompt, count = 1, brief = {}, notes = "" } = req.body;
      const apiKey = bodyKey || process.env.NVIDIA_API_KEY;

      if (!apiKey) return res.status(400).json({ error: 'NVIDIA API key is required' });

      const variantCount = Math.min(Math.max(1, parseInt(count) || 1), 15);
      console.log(`🤖 [AI] Generating ${variantCount} variants — product: ${brief.product || 'n/a'}`);

      // Build the seller context block from campaign brief
      const sellerContext = [
        brief.product      ? `Product/Service: ${brief.product}` : null,
        brief.industries   ? `Target Industries: ${brief.industries}` : null,
        brief.problems     ? `Problems We Solve: ${brief.problems}` : null,
        brief.solutions    ? `Our Solutions: ${brief.solutions}` : null,
        brief.technologies ? `Technologies/USP: ${brief.technologies}` : null,
        category           ? `Recipient Industry: ${category}` : null,
      ].filter(Boolean).join('\n');

      // 15 distinct sales-pitch approaches
      const approaches = [
        { name:'Pain-Agitate-Solve',          hook:'Describe one painful problem → amplify the business cost → reveal your fix',       cta:'ask for a 15-min call' },
        { name:'ROI Lead',                     hook:'Open with a specific metric (%, time, money) your clients gain → prove it → invite',cta:'offer a free audit or demo' },
        { name:'Burning Question',             hook:'Open with a sharp question that makes them think about a gap they have',           cta:'offer to show the answer on a call' },
        { name:'Before & After',               hook:'Paint the painful "before" state → contrast with the better "after" your product creates', cta:'ask if they want the same' },
        { name:'Industry Insight',             hook:'Share a real trend in their sector → connect it to the risk of doing nothing → position your offer', cta:'offer a strategy session' },
        { name:'Competitor Gap',               hook:'Mention what top players in their industry are doing that most businesses miss → offer to bridge that gap', cta:'request a quick intro call' },
        { name:'Cost of Inaction',             hook:'Quantify what it costs them every month to NOT solve this problem → make delay feel expensive', cta:'offer a no-obligation chat' },
        { name:'Social Proof',                 hook:'Reference a specific type of company you helped → result they got → why this matters for the prospect', cta:'offer to share case study' },
        { name:'Founder-to-Founder',           hook:'Direct, peer-to-peer tone — one business person to another — share a core belief about their problem', cta:'ask a direct yes/no question' },
        { name:'The Challenge',                hook:'Challenge a common assumption they likely hold → present a counterintuitive insight → position your solution', cta:'offer to prove it in 15 min' },
        { name:'Compliment + Gap',             hook:'Genuine compliment about something specific about their business → pivot to a gap → your bridge', cta:'ask for feedback or a reaction' },
        { name:'Quick Win Offer',              hook:'Lead with an immediate concrete value you can deliver before they commit anything', cta:'invite them to claim the quick win' },
        { name:'Data-Driven Urgency',          hook:'Use an industry statistic to create mild urgency → connect to their situation → your solution', cta:'invite them to act before competitors do' },
        { name:'Story-Based',                  hook:'2-sentence mini story about a client who had their exact problem → outcome → bridge to prospect', cta:'ask if this story sounds familiar' },
        { name:'Direct Pitch',                 hook:'No fluff — state exactly what you do, who you help, what result they get, why now',  cta:'clear, confident ask for a call time' },
      ];

      // Build one prompt per variant, then fire ALL in parallel — avoids Vercel timeout
      function buildPrompt(i) {
        const approach    = approaches[i % approaches.length];
        const temperature = Math.min(0.55 + i * 0.06, 1.0);

        const systemPrompt = `You are a world-class B2B sales email copywriter. Your emails consistently get 30%+ reply rates because they feel human, are razor-sharp on the prospect's pain, and make a compelling case for action.

SELLER CONTEXT (use this to make the pitch specific and credible):
${sellerContext || 'No brief provided — write a general outreach email for a tech company.'}

RECIPIENT:
- Name: ${name || 'the recipient (name unknown — use "Hi there," as greeting)'}
- Company: ${company || '[Company]'}
- Role: ${role || 'decision maker'}
${notes ? `- Personalization note: ${notes}\n  USE THIS to make the email specific to this person/company.` : ''}
${customPrompt ? `\nEXTRA INSTRUCTIONS: ${customPrompt}` : ''}

THIS VARIANT (#${i + 1} of ${variantCount}) — Approach: "${approach.name}"
Technique: ${approach.hook}
Call-to-action style: ${approach.cta}

RULES:
1. Length: 120–180 words total (short emails get more replies)
2. Subject line: 5–8 words, intriguing, not clickbait, no ALL CAPS
3. Opening: never start with "I hope this email finds you well" or "My name is"
4. Body: make the problem/solution SPECIFIC — use details from the seller context above
5. Tone: confident but not arrogant, human not corporate
6. CTA: one single clear ask — make it easy to say yes
7. Signature: always end with "Best,\nPawan Kumar\nEnginerds Tech Solution"

CRITICAL FORMATTING RULE — this is the most important rule:
The "body" field MUST use this EXACT structure with BLANK LINES (\\n\\n) between every section:

"Hi [Name],\\n\\n[Opening hook sentence.]\\n\\n[2-3 sentence body with problem and solution.]\\n\\n[One CTA sentence.]\\n\\nBest,\\nPawan Kumar\\nEnginerds Tech Solution"

NEVER write the whole email as one paragraph. ALWAYS put \\n\\n between the greeting, body paragraphs, CTA, and signature. The greeting "Hi [Name]," must be on its own line, the signature must be on its own lines.

Return ONLY valid JSON. No markdown. No code fences. Exactly:
{"subject":"...","body":"..."}`;

        const userPrompt = `Write variant ${i + 1} using the "${approach.name}" approach. Subject and opening must differ from all other variants.`;

        return { approach, temperature, systemPrompt, userPrompt };
      }

      async function fetchVariant(i) {
        const { approach, temperature, systemPrompt, userPrompt } = buildPrompt(i);
        try {
          const response = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: process.env.NVIDIA_MODEL || 'nvidia/nemotron-3.5-lightning-30b-a3b',
              messages: [{ role:'system', content:systemPrompt }, { role:'user', content:userPrompt }],
              temperature,
              max_tokens: 900,
              top_p: 0.95,
              // Nemotron-3.x are reasoning models — turn thinking OFF so `content`
              // returns the clean email JSON instead of chain-of-thought.
              chat_template_kwargs: { enable_thinking: false },
            })
          });

          if (!response.ok) throw new Error(`NVIDIA API ${response.status}`);
          const data = await response.json();
          if (!data.choices?.[0]?.message) throw new Error('Empty NVIDIA response');

          const raw = data.choices[0].message.content;
          let result;

          // ── Robust JSON extraction ─────────────────────────────────────
          // The model sometimes emits literal newlines inside the JSON string
          // (invalid JSON) or wraps output in markdown fences. We try multiple
          // extraction strategies before falling back to plain-text parsing.
          const cleanRaw = raw.replace(/```json\n?/gi,'').replace(/```\n?/g,'').trim();

          // Strategy 1: direct JSON.parse (works when model behaves)
          try { result = JSON.parse(cleanRaw); } catch { /* try next */ }

          // Strategy 2: find the outermost {...} block and parse it
          if (!result) {
            const jsonBlock = cleanRaw.match(/\{[\s\S]*\}/);
            if (jsonBlock) { try { result = JSON.parse(jsonBlock[0]); } catch { /* try next */ } }
          }

          // Strategy 3: regex-extract "subject" and "body" field values directly.
          // This handles literal (unescaped) newlines inside string values — a
          // common model failure mode that breaks JSON.parse.
          if (!result || typeof result.body !== 'string') {
            const subMatch  = cleanRaw.match(/"subject"\s*:\s*"((?:[^"\\]|\\.)*)"/);
            const bodyMatch = cleanRaw.match(/"body"\s*:\s*"((?:[^"\\]|\\[\s\S])*?)"\s*[,}]/s);
            if (subMatch || bodyMatch) {
              const unescape = s => s
                .replace(/\\n/g,  '\n')
                .replace(/\\t/g,  '\t')
                .replace(/\\"/g,  '"')
                .replace(/\\\\/g, '\\');
              result = {
                subject: subMatch  ? unescape(subMatch[1]).trim()  : null,
                body:    bodyMatch ? unescape(bodyMatch[1]).trim()  : null,
              };
            }
          }

          // Strategy 4: the model returned plain text (no JSON at all) — use it as body
          if (!result) {
            const lines = cleanRaw.split('\n');
            const firstLine = lines[0].trim();
            result = {
              subject: firstLine.length < 100 ? firstLine : null,
              body:    firstLine.length < 100 ? lines.slice(1).join('\n').trim() : cleanRaw,
            };
          }

          result.subject  = (result.subject || '').replace(/^["']|["']$/g,'').trim() || `Opportunity for ${company || '[Company]'}`;
          result.body     = (result.body    || '').replace(/^["']|["']$/g,'').trim() || `Hi ${name || 'there'},\n\nWould you be open to a quick 15-minute chat?\n\nBest,\nPawan Kumar\nEnginerds Tech Solution`;

          // Final sanity check — if body still looks like raw JSON, re-extract
          if (/^\s*\{/.test(result.body) && result.body.includes('"subject"')) {
            const m = result.body.match(/"body"\s*:\s*"([\s\S]+?)"\s*}/);
            if (m) result.body = m[1].replace(/\\n/g,'\n').replace(/\\"/g,'"').trim();
          }

          result.approach = approach.name;

          console.log(`✅ Variant ${i+1} [${approach.name}]:`, result.subject.substring(0, 60));
          return result;

        } catch (err) {
          console.error(`❌ Variant ${i+1} failed:`, err.message);
          return { subject: null, body: null, approach: approach.name, fallback: true, error: err.message };
        }
      }

      // Fire in batches of 3 to avoid Vercel 10s timeout and NVIDIA rate limits
      const BATCH = 3;
      const variants = [];
      for (let b = 0; b < variantCount; b += BATCH) {
        const batch = Array.from({ length: Math.min(BATCH, variantCount - b) }, (_, k) => fetchVariant(b + k));
        const results = await Promise.all(batch);
        variants.push(...results);
      }

      const failedCount = variants.filter(v => v.fallback).length;
      const firstError  = variants.find(v => v.error)?.error;

      if (failedCount > 0) {
        console.error(`⚠️ [AI] ${failedCount}/${variantCount} variants failed. First error: ${firstError}`);
      }
      console.log(`✅ [AI] Done — ${variants.length - failedCount} AI + ${failedCount} fallback`);
      return res.json({ variants: variants.filter(v => !v.fallback || v.subject), count: variants.length, failedCount, firstError: firstError || null });

    } catch (error) {
      console.error('❌ AI Generation fatal error:', error.message);
      return res.status(500).json({ error: error.message });
    }
  }

  // ── EMAIL VERIFICATION (free MX DNS check) ───────────────────────────
  if (type === "verify-email") {
    const email = req.query.email || "";
    const parts = email.trim().split("@");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return res.json({ valid: false, reason: "Invalid format" });
    }
    const domain = parts[1].toLowerCase();
    try {
      const records = await dns.resolveMx(domain);
      if (records && records.length > 0) {
        return res.json({ valid: true, domain, mx: records[0].exchange });
      }
      return res.json({ valid: false, reason: "No mail server for this domain" });
    } catch {
      return res.json({ valid: false, reason: "Domain not found or unreachable" });
    }
  }

  // ── BULK EMAIL VERIFICATION ──────────────────────────────────────────
  if (type === "verify-bulk" && req.method === "POST") {
    const { emails = [] } = req.body;
    const results = {};
    // Cache MX results per domain to avoid redundant lookups
    const domainCache = {};
    for (const email of emails.slice(0, 200)) {
      const parts = email.trim().split("@");
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        results[email] = { valid: false, reason: "Invalid format" };
        continue;
      }
      const domain = parts[1].toLowerCase();
      if (domainCache[domain] === undefined) {
        try {
          const records = await dns.resolveMx(domain);
          domainCache[domain] = records && records.length > 0;
        } catch {
          domainCache[domain] = false;
        }
      }
      results[email] = domainCache[domain]
        ? { valid: true }
        : { valid: false, reason: "No mail server for domain" };
    }
    return res.json({ results });
  }

  // ── DELIVERABILITY SCORE ──────────────────────────────────────────────
  if (type === "deliverability" && req.method === "POST") {
    const { subject = "", body = "", fromDomain = "", replyTo = "" } = req.body;
    const checks = [];
    let score = 10;

    // Subject checks
    if (!subject.trim()) {
      checks.push({ label: "Subject line missing", pass: false, impact: -3 }); score -= 3;
    } else {
      const subjectWords = subject.trim().split(/\s+/).length;
      if (subjectWords < 3)  { checks.push({ label: "Subject too short (< 3 words)",  pass: false, impact: -1 }); score -= 1; }
      if (subjectWords > 12) { checks.push({ label: "Subject too long (> 12 words)",   pass: false, impact: -1 }); score -= 1; }

      const SPAM_SUBJECT = ["free","winner","won","prize","cash","urgent","act now","limited time","click here","guaranteed","no risk","100%","make money","earn money","order now","buy now","discount","sale","offer expires","congratulations","dear friend","special promotion"];
      const subjectLower = subject.toLowerCase();
      const spamHits = SPAM_SUBJECT.filter(w => subjectLower.includes(w));
      if (spamHits.length > 0) {
        checks.push({ label: `Spam words in subject: ${spamHits.slice(0,3).join(", ")}`, pass: false, impact: -spamHits.length });
        score -= Math.min(spamHits.length, 3);
      }

      if (/[A-Z]{4,}/.test(subject)) { checks.push({ label: "CAPS LOCK words in subject", pass: false, impact: -2 }); score -= 2; }
      if ((subject.match(/!/g)||[]).length > 1) { checks.push({ label: "Multiple ! in subject", pass: false, impact: -1 }); score -= 1; }
      if (!/[?!.]$/.test(subject.trim())) checks.push({ label: "Subject has natural ending", pass: true, impact: 0 });
    }

    // Body checks
    const wordCount = body.trim().split(/\s+/).filter(Boolean).length;
    if (wordCount < 40)  { checks.push({ label: `Body too short (${wordCount} words, aim for 80–180)`, pass: false, impact: -2 }); score -= 2; }
    if (wordCount > 300) { checks.push({ label: `Body too long (${wordCount} words, aim for 80–180)`,  pass: false, impact: -1 }); score -= 1; }
    if (wordCount >= 40 && wordCount <= 200) checks.push({ label: `Good email length (${wordCount} words)`, pass: true, impact: 0 });

    // No "unsubscribe link" check on purpose: the footer link was removed from every email by design
    // (opt-out is the "Not Interested" button + replies), so this check could only ever lower the
    // score — and a score under 5 BLOCKS sending — for a thing nobody can fix.

    const linkCount = (body.match(/https?:\/\//g)||[]).length;
    if (linkCount > 3) { checks.push({ label: `Too many links (${linkCount}) — max 3`, pass: false, impact: -1 }); score -= 1; }
    else if (linkCount > 0) checks.push({ label: `${linkCount} link(s) — looks natural`, pass: true, impact: 0 });

    const hasPersonalization = /\[name\]|\[company\]|\[role\]/i.test(body) || /\{name\}|\{company\}/i.test(body);
    if (hasPersonalization) checks.push({ label: "Personalization tokens detected", pass: true, impact: 0 });

    const SPAM_BODY = ["click here","free offer","act now","limited time","order now","buy now","no obligation","no credit card","risk free","100% free","earn extra","work from home","make money fast"];
    const bodyLower = body.toLowerCase();
    const bodySpam = SPAM_BODY.filter(w => bodyLower.includes(w));
    if (bodySpam.length > 0) {
      checks.push({ label: `Spam phrases in body: ${bodySpam.slice(0,2).join(", ")}`, pass: false, impact: -bodySpam.length });
      score -= Math.min(bodySpam.length, 2);
    }

    const hasSignature = /best,|regards,|cheers,|sincerely,/i.test(body);
    if (hasSignature) checks.push({ label: "Professional signature found", pass: true, impact: 0 });
    else { checks.push({ label: "No signature detected", pass: false, impact: -1 }); score -= 1; }

    score = Math.max(0, Math.min(10, score));
    const rating = score >= 8 ? "Excellent" : score >= 6 ? "Good" : score >= 4 ? "Fair" : "Poor";
    return res.json({ score, rating, checks, wordCount });
  }

  // ── LEAD SCORES ───────────────────────────────────────────────────────
  if (type === "lead-scores") {
    try {
      if (!ids) return res.json({});
      const leadIds = ids.split(",").filter(Boolean);
      await ensureTable();
      const sql = getSql();
      // Only return scores for leads in campaigns belonging to this user
      const rows = await sql`
        SELECT te.lead_id,
          COUNT(*) FILTER (WHERE te.event_type = 'open'  AND (te.is_bot IS NOT TRUE)) AS opens,
          COUNT(*) FILTER (WHERE te.event_type = 'click' AND (te.is_bot IS NOT TRUE)) AS clicks
        FROM tracking_events te
        JOIN campaigns c ON c.id = te.campaign_id
        WHERE te.lead_id = ANY(${leadIds})
          AND (c.user_id = ${userId} OR ${userId} = 'admin')
        GROUP BY te.lead_id
      `;
      const scores = {};
      rows.forEach(r => {
        const opens  = parseInt(r.opens)  || 0;
        const clicks = parseInt(r.clicks) || 0;
        // Scoring: first open=20, each additional open=5 (cap 40), each click=15 (cap 45)
        const openScore  = Math.min(20 + Math.max(0, opens - 1) * 5, 40);
        const clickScore = Math.min(clicks * 15, 45);
        const raw = opens > 0 ? openScore + clickScore : 0;
        scores[r.lead_id] = { score: Math.min(raw, 100), opens, clicks,
          label: raw >= 70 ? "Hot" : raw >= 40 ? "Warm" : raw > 0 ? "Engaged" : "Cold" };
      });
      leadIds.forEach(id => { if (!scores[id]) scores[id] = { score: 0, opens: 0, clicks: 0, label: "Cold" }; });
      return res.json(scores);
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── TEST NVIDIA API KEY ───────────────────────────────────────────────
  if (type === "test-nvidia" && req.method === "POST") {
    const { apiKey: bodyKey } = req.body || {};
    const apiKey = bodyKey || process.env.NVIDIA_API_KEY;
    if (!apiKey) return res.status(400).json({ ok: false, error: "No API key provided" });
    try {
      const r = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: process.env.NVIDIA_MODEL || "nvidia/nemotron-3.5-lightning-30b-a3b",
          messages: [{ role: "user", content: "Reply with just the word OK" }],
          max_tokens: 64,
          temperature: 0,
          chat_template_kwargs: { enable_thinking: false },
        }),
      });
      const data = await r.json();
      if (!r.ok) return res.json({ ok: false, error: data.detail || data.message || `HTTP ${r.status}` });
      const reply = data.choices?.[0]?.message?.content || "";
      console.log(`✅ [NVIDIA TEST] Key valid — reply: ${reply.trim()}`);
      return res.json({ ok: true, reply: reply.trim() });
    } catch (e) {
      return res.json({ ok: false, error: e.message });
    }
  }

  // ── BEST PERFORMING VARIANT ───────────────────────────────────────────
  if (type === "best-variant") {
    try {
      const campaignId = req.query.campaignId;
      if (!campaignId) return res.json({ variantIndex: 0, reason: "no campaignId" });
      await ensureTable();
      const sql = getSql();
      // Verify campaign belongs to this user before returning variant stats
      const campaign = await sql`SELECT id, user_id FROM campaigns WHERE id = ${campaignId} LIMIT 1`.catch(() => []);
      if (!campaign.length || (campaign[0].user_id !== userId && userId !== 'admin')) {
        return res.json({ variantIndex: 0, reason: "unauthorized" });
      }
      // For each variant_index, compute open rate = opens / sends
      const rows = await sql`
        SELECT cl.variant_index,
          COUNT(DISTINCT cl.lead_id) AS sends,
          COUNT(DISTINCT te.lead_id) FILTER (WHERE te.event_type = 'open' AND (te.is_bot IS NOT TRUE)) AS openers
        FROM campaign_leads cl
        LEFT JOIN tracking_events te ON te.lead_id = cl.lead_id AND te.campaign_id = cl.campaign_id
        WHERE cl.campaign_id = ${campaignId} AND cl.status = 'sent'
        GROUP BY cl.variant_index
        ORDER BY (COUNT(DISTINCT te.lead_id) FILTER (WHERE te.event_type = 'open' AND (te.is_bot IS NOT TRUE))::float /
                  NULLIF(COUNT(DISTINCT cl.lead_id), 0)) DESC NULLS LAST
        LIMIT 1
      `;
      if (!rows.length) return res.json({ variantIndex: 0, reason: "no data" });
      const best = rows[0];
      const openRate = best.sends > 0 ? Math.round((parseInt(best.openers) / parseInt(best.sends)) * 100) : 0;
      return res.json({ variantIndex: parseInt(best.variant_index), sends: parseInt(best.sends), openers: parseInt(best.openers), openRate });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // POST /api/ops?type=resubscribe  { email }
  // Removes the address from the opt-out table (the one list every send checks) AND puts the lead's
  // status / pipeline stage back to what they were before the opt-out. See _optout.js.
  if (type === "resubscribe" && req.method === "POST") {
    try {
      const { email } = req.body || {};
      if (!email) return res.status(400).json({ error: "Missing email" });
      const r = await optIn(email);
      return res.json({ ok: true, ...r });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // POST /api/ops?type=run-scheduled  (also GET for external cron pings)
  // Finds due SCHEDULED campaigns and executes them.
  // Called client-side from CampaignHistory when scheduled_at <= now.
  if (type === "run-scheduled" && (req.method === "POST" || req.method === "GET")) {
    const appUrl = process.env.APP_URL || "https://enginerdsmail.vercel.app";
    const sql2   = getSql();
    const now2   = Date.now();
    try {
      const due = await sql2`
        SELECT * FROM campaigns
        WHERE status = 'SCHEDULED' AND scheduled_at IS NOT NULL AND scheduled_at <= ${now2}
        ORDER BY scheduled_at ASC LIMIT 10
      `;
      if (!due.length) return res.json({ ok: true, ran: 0 });

      let ran = 0;
      const results = [];
      for (const camp of due) {
        const claimed = await sql2`
          UPDATE campaigns SET status = 'RUNNING'
          WHERE id = ${camp.id} AND status = 'SCHEDULED' RETURNING id
        `;
        if (!claimed.length) continue;

        const result = { id: camp.id, name: camp.name, sent: 0, failed: 0, skipped: 0 };
        try {
          const cfgRaw = typeof camp.schedule_config === 'string'
            ? JSON.parse(camp.schedule_config || '{}')
            : (camp.schedule_config || {});
          // resume_config is the canonical source of campaign settings (mode, customSubj, customBody, variants, etc.)
          // Fall back to top-level cfgRaw keys for older campaigns that predate resume_config
          const rc = cfgRaw.resume_config || cfgRaw;
          const cfg              = rc.cfg              || cfgRaw.cfg              || {};
          const variants         = rc.variants?.length ? rc.variants : (cfgRaw.variants || []);
          const selectedSenders  = rc.senderProfiles   ? rc.senderProfiles.map(p => p.user || p.email || '') : (cfgRaw.selectedSenders || []);
          const selectedAttachments = rc.selectedAtts  || cfgRaw.selectedAttachments || [];
          const usePersonalization  = rc.usePersonalization  ?? cfgRaw.usePersonalization  ?? false;
          const attachmentText      = rc.attachmentText      || cfgRaw.attachmentText      || '';
          const sendMode         = rc.mode             || (variants.length ? 'ai' : 'fallback');
          const customSubj       = rc.customSubj       || '';
          const customBody       = rc.customBody       || '';
          console.log(`[OPS SCHED] camp=${camp.id} mode=${sendMode} customBody=${customBody ? 'YES ('+customBody.length+' chars)' : 'EMPTY'} variants=${variants.length}`);
          const uid = camp.user_id;
          if (!uid) throw new Error("campaign.user_id missing");

          const leadsKey    = uid === 'admin' ? 'crm:leads'    : `crm:leads:${uid}`;
          const profilesKey = uid === 'admin' ? 'crm:profiles' : `crm:profiles:${uid}`;
          const [lRaw, pRaw] = await Promise.all([get(leadsKey), get(profilesKey)]);
          const allLeads    = lRaw ? JSON.parse(lRaw) : [];
          const allProfiles = pRaw ? JSON.parse(pRaw) : [];

          const fv = (cfg.filterVal || '').trim().toLowerCase();
          let targets;
          if      (cfg.target === 'all')      targets = allLeads.slice();
          else if (cfg.target === 'valid')    targets = allLeads.filter(l => l.status === 'VALID');
          else if (cfg.target === 'followup') targets = allLeads.filter(l => l.status === 'FOLLOW-UP');
          else if (cfg.target === 'hot')      targets = allLeads.filter(l => l.pipelineStage === 'HOT');
          else if (cfg.target === 'group')    targets = allLeads.filter(l => (l.group||'').toLowerCase() === fv);
          else                                targets = allLeads.filter(l => l.status === 'VALID');
          // A schedule made with the current UI stores the EXACT recipient list the user previewed
          // (targetIds) — every target mode, in order, no silent cut-off. Older schedules keep the
          // old rule (first `batch` leads of the simple target modes).
          const targetIds = Array.isArray(cfgRaw.targetIds) ? cfgRaw.targetIds.map(String) : null;
          if (targetIds) { const byId = new Map(allLeads.filter(Boolean).map(x => [String(x.id), x])); targets = targetIds.map(id => byId.get(id)).filter(Boolean); }
          targets = targets.filter(isSendable);   // never bad / unsubscribed / held / deleted addresses
          if (!targetIds) targets = targets.slice(0, cfg.batch || 30);
          const { interestHtml: buildInterestHtml } = require('./_retryJob');
          const btnCfg = { showInterested: !!(rc.showInterested ?? cfgRaw.showInterested), showNotInterested: !!(rc.showNotInterested ?? cfgRaw.showNotInterested) };
          const exhausted = new Set();   // senders whose daily cap is used up (server-enforced, see _sendcap.js)
          let stoppedAt = -1;            // index of the first lead that could not be sent because every sender is capped

          const senders = allProfiles.filter(p =>
            p.active && (!selectedSenders.length || selectedSenders.includes(p.user || p.email || ''))
          );
          if (!senders.length) throw new Error("No active sender profiles");

          for (let i = 0; i < targets.length; i++) {
            const l       = targets[i];
            const usable  = senders.filter(p => !exhausted.has(p.user || p.email || ''));
            if (!usable.length) { stoppedAt = i; break; }
            const profile = usable[i % usable.length];
            const varIdx  = i % (variants.length || 1);
            const nameT   = l.name || 'there';
            const compT   = l.company || 'your company';
            const sub     = s => (s||'').replace(/\[Name\]/gi,nameT).replace(/\[Company\]/gi,compT).replace(/\[Role\]/gi,l.role||'').replace(/their company/gi,compT);

            let subject, body;
            if (sendMode === 'custom' && customBody) {
              // Custom mode — use exactly what the user typed, with token substitution
              subject = sub(customSubj) || `Message for ${l.company||'your business'}`;
              body    = sub(customBody);
              if (usePersonalization && l.notes?.trim()) {
                const hook = `Given that ${compT} ${l.notes.trim().replace(/^(is |are |has |have )/i, '')},`;
                body = body.replace(/^(Hi [^\n,]+,\n\n)/i, `$1${hook} `);
              }
            } else if (variants.length) {
              // AI mode — rotate through variants
              subject = sub(variants[varIdx].subject);
              body    = sub(variants[varIdx].body);
              if (usePersonalization && l.notes?.trim()) {
                const hook = `Given that ${compT} ${l.notes.trim().replace(/^(is |are |has |have )/i, '')},`;
                body = body.replace(/^(Hi [^\n,]+,\n\n)/i, `$1${hook} `);
              }
            } else {
              subject = `Question for ${l.company||'your business'}`;
              body    = `Hi ${nameT},\n\nI noticed ${compT} and thought we could help.\n\nBest,\nPawan Kumar\nEnginerds Tech Solution`;
            }
            // Append link attachments (legacy text links) if any were configured
            if (attachmentText) body = body + attachmentText;

            const ep = profile.type === 'gmail' ? '/api/send-email' : '/api/send-smtp';
            const pl = { leadId:l.id, to:l.email, subject, body, senderName:cfg.sender||'Enginerds Tech', replyTo:cfg.replyTo||'', campaignId:camp.id, attachments:(selectedAttachments||[]).map(a=>({id: a && a.id ? a.id : a})), interestHtml: buildInterestHtml(l.id, camp.id, btnCfg) };
            if (profile.type === 'smtp')  pl.smtpConfig = profile;
            if (profile.type === 'gmail') {
              pl.gmailUser = profile.user;
              if (profile.alias) pl.fromEmail = profile.alias;
            }

            let sendStatus   = 'FAILED';
            let failReason   = null;
            let msgId        = null;
            try {
              const r    = await internalFetch(ep, pl);
              const data = await r.json().catch(()=>({}));
              if      (data.skipped)        { sendStatus = 'SKIPPED'; result.skipped++;  failReason = data.reason || 'Unsubscribed'; }
              else if (data.bounced)        { sendStatus = 'BOUNCED'; result.failed++;   failReason = data.reason || 'Bounced'; }
              else if (data.rateLimited)    { exhausted.add(profile.user || profile.email || ''); i--; continue; }   // daily cap: try this lead with the next sender
              else if (r.ok && !data.error) { sendStatus = 'SENT';    result.sent++;     msgId = data.messageId || null; }
              else {
                result.failed++;
                failReason = data.error || data.reason || `Send failed (HTTP ${r.status})`;
              }
            } catch(e) { result.failed++; failReason = e.message || 'Network error'; }

            await sql2`
              INSERT INTO campaign_leads (campaign_id,user_id,lead_id,lead_name,lead_email,lead_company,status,subject,body,sent_at,variant_index,failure_reason,message_id,sender_email)
              VALUES (${camp.id},${uid},${l.id},${l.name||''},${l.email||''},${l.company||''},${sendStatus},${subject||''},${body||''},${Date.now()},${varIdx},${failReason},${msgId},${profile.user||profile.email||''})
            `.catch(()=>{});

            // ── Auto-set CONTACTED stage on successful send ──────────────────
            // COLD → CONTACTED when email is successfully sent
            if (sendStatus === 'SENT') {
              try {
                const lKey  = uid === 'admin' ? 'crm:leads' : `crm:leads:${uid}`;
                // locked single-lead update (see _leadstore.js) — never rewrites the list from a stale copy
                const pr = await leadstore.patchLeadById(lKey, l.id, x => x.pipelineStage === 'COLD' ? { ...x, pipelineStage: 'CONTACTED' } : x);
                if (pr.written) console.log(`📬 [STAGE] ${l.id} COLD → CONTACTED (email sent)`);
              } catch(e) { console.error('[STAGE] CONTACTED update failed:', e.message); }
            }

            if (i < targets.length - 1 && (cfg.rate||0) > 0)
              await new Promise(r => setTimeout(r, cfg.rate * 1000));
          }

          if (stoppedAt >= 0) {
            // Daily caps used up: the remaining recipients are queued (PENDING) and the campaign is
            // paused with cap_pause, so the server continues it automatically after 24 h (_retryJob.js).
            const rest = targets.slice(stoppedAt);
            for (const x of rest) await sql2`
              INSERT INTO campaign_leads (campaign_id,user_id,lead_id,lead_name,lead_email,lead_company,status)
              VALUES (${camp.id},${uid},${x.id},${x.name||''},${x.email||''},${x.company||''},'PENDING')`.catch(()=>{});
            const pausedCfg = { ...cfgRaw, paused_at: Date.now(), pending_count: rest.length, cap_pause: true, pause_reason: 'cap',
              resume_config: { senderProfiles: senders, variants, mode: sendMode, customSubj, customBody, cfg, selectedAtts: (selectedAttachments||[]).map(a => a && a.id ? a : { id: a }),
                usePersonalization, attachmentText, senderName: cfg.sender || 'Enginerds Tech', replyTo: cfg.replyTo || '', ...btnCfg } };
            await sql2`UPDATE campaigns SET status='PAUSED', total_sent=${result.sent}, total_failed=${result.failed}, total_skipped=${result.skipped},
              stats=${JSON.stringify({sent:result.sent,failed:result.failed,skipped:result.skipped})}::jsonb, schedule_config=${JSON.stringify(pausedCfg)}::jsonb WHERE id=${camp.id}`;
            ran++;
            results.push({ ...result, status:'PAUSED', queued: rest.length });
            continue;
          }
          await sql2`
            UPDATE campaigns SET status='COMPLETED', total_sent=${result.sent}, total_failed=${result.failed}, total_skipped=${result.skipped},
              stats=${JSON.stringify({sent:result.sent,failed:result.failed,skipped:result.skipped})}::jsonb
            WHERE id=${camp.id}
          `;
          ran++;
          results.push({ ...result, status:'COMPLETED' });
        } catch(err) {
          console.error(`[run-scheduled] campaign ${camp.id} failed:`, err.message);
          await sql2`UPDATE campaigns SET status='FAILED' WHERE id=${camp.id}`.catch(()=>{});
          results.push({ ...result, status:'FAILED', error:err.message });
        }
      }
      return res.json({ ok:true, ran, results });
    } catch(err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── REPLY DETECTION (polls Gmail for replies to sent campaigns) ──────
  if (type === "check-replies" && (req.method === "GET" || req.method === "POST")) {
    try {
      const { get: redisGet, set: redisSet } = require('./_redis');
      const sql = getSql();
      const appUrl = process.env.APP_URL || "https://enginerdsmail.vercel.app";

      // Get access token
      const expiresAt = parseInt(await redisGet('gmail:expires_at') || '0');
      let accessToken = await redisGet('gmail:access_token');
      if (Date.now() > expiresAt - 60000) {
        const refreshToken = await redisGet('gmail:refresh_token');
        if (!refreshToken) return res.json({ ok: false, reason: 'Gmail not connected' });
        const tr = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: refreshToken, grant_type: 'refresh_token' }),
        });
        const td = await tr.json();
        if (td.access_token) {
          accessToken = td.access_token;
          await redisSet('gmail:access_token', accessToken);
          await redisSet('gmail:expires_at', String(Date.now() + td.expires_in * 1000));
        }
      }
      if (!accessToken) return res.json({ ok: false, reason: 'No access token' });

      // Search Gmail INBOX for messages with Re: subject
      const sinceTs  = Math.floor((Date.now() - 7 * 86400000) / 1000); // last 7 days
      const query    = `in:inbox subject:Re: after:${sinceTs}`;
      const listRes  = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}&maxResults=50`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const listData = await listRes.json();
      const messages = listData.messages || [];

      // Get all sent lead emails to match against
      const sentLeads = await sql`
        SELECT DISTINCT lead_email, lead_id, lead_name FROM campaign_leads
        WHERE status = 'SENT' AND sent_at > ${Date.now() - 30 * 86400000}
      `.catch(() => []);
      const emailToLeadMap = {};
      sentLeads.forEach(l => { if (l.lead_email) emailToLeadMap[l.lead_email.toLowerCase()] = l; });

      let repliesFound = 0;
      const repliedLeads = [];

      for (const msg of messages.slice(0, 20)) {
        try {
          const msgRes  = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${msg.id}?format=metadata&metadataHeaders=From&metadataHeaders=Reply-To`, {
            headers: { Authorization: `Bearer ${accessToken}` }
          });
          const msgData = await msgRes.json();
          const fromHeader = msgData.payload?.headers?.find(h => h.name === 'From')?.value || '';
          const emailMatch = fromHeader.match(/<([^>]+)>/) || [null, fromHeader];
          const senderEmail = emailMatch[1]?.toLowerCase()?.trim();
          if (!senderEmail || !emailToLeadMap[senderEmail]) continue;

          const lead = emailToLeadMap[senderEmail];
          // Check if already marked as replied
          const already = await sql`SELECT id FROM campaign_leads WHERE lead_id=${lead.lead_id} AND status='REPLIED' LIMIT 1`.catch(()=>[]);
          if (already.length) continue;

          // Mark as replied
          await sql`UPDATE campaign_leads SET status='REPLIED' WHERE lead_id=${lead.lead_id} AND status='SENT'`.catch(()=>{});

          // Update lead pipeline stage to REPLIED
          const lKey   = userId === 'admin' ? 'crm:leads' : `crm:leads:${userId}`;
          // Locked single-lead update. A reply never downgrades a closed/negative stage (WON, LOST,
          // UNSUBSCRIBED, NOT-INTERESTED, DEMO, QUOTED keep their stage).
          const KEEP = new Set(['WON','LOST','UNSUBSCRIBED','NOT-INTERESTED','DEMO','QUOTED']);
          await leadstore.patchLeadById(lKey, lead.lead_id, l => KEEP.has(l.pipelineStage) ? l : { ...l, pipelineStage: 'REPLIED' }).catch(e => console.warn('[REPLIES] stage update failed:', e.message));
          // They answered: someone should now talk to them by hand → active-conversation hold, so no
          // campaign mails them until the hold is released (Interests → On hold).
          await addHold({ email: lead.lead_email, type: 'conversation', reason: 'Reply received ' + new Date().toISOString().slice(0, 10), leadId: lead.lead_id, userId, name: lead.lead_name, company: lead.lead_company, by: 'reply-detected' }).catch(e => console.warn('[REPLIES] hold not added:', e.message));

          // Auto-create HIGH priority follow-up task
          const tKey   = userId === 'admin' ? 'crm:activity' : `crm:activity:${userId}`;
          const actRaw = await sql`SELECT value FROM kv_store WHERE key=${tKey} LIMIT 1`.catch(()=>[]);
          const activity = actRaw.length ? JSON.parse(actRaw[0].value) : [];
          const exists = activity.some(a => a.type === 'reply-followup' && a.leadId === lead.lead_id && !a.done);
          if (!exists) {
            activity.unshift({
              id: `task_reply_${Date.now()}_${lead.lead_id.slice(-4)}`,
              type: 'reply-followup',
              leadId: lead.lead_id,
              title: `🚨 ${lead.lead_name || lead.lead_email} replied to your email!`,
              detail: 'They replied — this is a hot lead. Follow up NOW.',
              priority: 'HIGH',
              dueDate: new Date().toISOString().split('T')[0],
              done: false,
              createdAt: Date.now(),
              autoCreated: true,
            });
            await sql`UPDATE kv_store SET value=${JSON.stringify(activity)} WHERE key=${tKey}`.catch(async () => {
              await sql`INSERT INTO kv_store (key,value,expires_at) VALUES (${tKey},${JSON.stringify(activity)},NULL) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`.catch(()=>{});
            });
          }

          // SSE alert
          try { require('./sse').emit('reply_event', { leadId: lead.lead_id, leadName: lead.lead_name, email: senderEmail, ts: Date.now() }); } catch {}

          repliesFound++;
          repliedLeads.push({ leadId: lead.lead_id, email: senderEmail, name: lead.lead_name });
        } catch {}
      }

      return res.json({ ok: true, checked: messages.length, repliesFound, repliedLeads });
    } catch(err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── DRIP RUNNER (send due drip sequence steps) ────────────────────────
  if (type === "run-drip" && (req.method === "GET" || req.method === "POST")) {
    try {
      const sql = getSql();
      const appUrl = process.env.APP_URL || "https://enginerdsmail.vercel.app";
      const now2   = Date.now();

      // Find due enrollments
      const due = await sql`
        SELECT e.*, s.steps, s.name as seq_name, s.user_id as seq_user_id
        FROM drip_enrollments e
        JOIN drip_sequences s ON s.id = e.sequence_id
        WHERE e.status = 'active' AND e.next_send_at <= ${now2}
        LIMIT 50
      `.catch(()=>[]);

      let sent = 0; let skipped = 0;
      for (const enroll of due) {
        try {
          const steps = typeof enroll.steps === 'string' ? JSON.parse(enroll.steps||'[]') : (enroll.steps||[]);
          const step  = steps[enroll.step_index];
          if (!step) {
            await sql`UPDATE drip_enrollments SET status='completed' WHERE id=${enroll.id}`.catch(()=>{});
            continue;
          }

          // ── Feature 7: Behaviour-based trigger check ─────────────────────
          // step.trigger: 'always' (default) | 'if_opened' | 'if_clicked' | 'if_not_opened'
          const trigger = step.trigger || 'always';
          if (trigger !== 'always') {
            // Check what the lead has done in ANY previous campaign or drip step
            const prevEvents = await sql`
              SELECT event_type FROM tracking_events
              WHERE lead_id = ${enroll.lead_id} AND (is_bot IS NOT TRUE)
              LIMIT 50
            `.catch(() => []);
            const hasOpened  = prevEvents.some(e => e.event_type === 'open');
            const hasClicked = prevEvents.some(e => e.event_type === 'click');

            let conditionMet = true;
            if      (trigger === 'if_opened'     && !hasOpened)  conditionMet = false;
            else if (trigger === 'if_clicked'    && !hasClicked) conditionMet = false;
            else if (trigger === 'if_not_opened' && hasOpened)   conditionMet = false;

            if (!conditionMet) {
              // Skip this step — advance to next or complete
              const nextStepIdx2 = enroll.step_index + 1;
              const nextStep2    = steps[nextStepIdx2];
              if (nextStep2) {
                const nextSendAt2 = now2 + (nextStep2.delayDays || 1) * 86400000;
                await sql`UPDATE drip_enrollments SET step_index=${nextStepIdx2}, next_send_at=${nextSendAt2} WHERE id=${enroll.id}`.catch(()=>{});
              } else {
                await sql`UPDATE drip_enrollments SET status='completed' WHERE id=${enroll.id}`.catch(()=>{});
              }
              console.log(`[DRIP] Skipped step ${enroll.step_index} for ${enroll.lead_id} — trigger: ${trigger} not met`);
              skipped++;
              continue;
            }
          }

          // Also check: if lead unsubscribed or replied, pause drip
          const leadStatus = await sql`
            SELECT status FROM campaign_leads
            WHERE lead_id = ${enroll.lead_id} AND status IN ('REPLIED','UNSUBSCRIBED')
            LIMIT 1
          `.catch(() => []);
          if (leadStatus.length > 0) {
            await sql`UPDATE drip_enrollments SET status='paused' WHERE id=${enroll.id}`.catch(()=>{});
            console.log(`[DRIP] Paused drip for ${enroll.lead_id} — status: ${leadStatus[0].status}`);
            skipped++;
            continue;
          }

          // Opted out (any route) → stop this drip. The send endpoint would refuse anyway.
          if (await isOptedOut(enroll.lead_email).catch(() => false)) {
            await sql`UPDATE drip_enrollments SET status='paused' WHERE id=${enroll.id}`.catch(()=>{});
            console.log(`[DRIP] Paused drip for ${enroll.lead_id} — opted out`);
            skipped++;
            continue;
          }

          // Send the email
          const gmailUser = await require('./_redis').get('gmail:email');
          const payload   = {
            leadId: enroll.lead_id, to: enroll.lead_email,
            subject: step.subject || `Follow-up from ${enroll.seq_name}`,
            body:    step.body    || 'Hi, just following up!',
            senderName: step.senderName || 'EnginErds',
            gmailUser,
            userId: enroll.user_id || enroll.seq_user_id || undefined,   // whose uploaded signature to attach
          };
          const sendRes = await internalFetch('/api/send-email', payload);
          const sendData = await sendRes.json().catch(()=>({}));

          const nextStepIdx = enroll.step_index + 1;
          const nextStep    = steps[nextStepIdx];
          if (nextStep) {
            const nextSendAt = now2 + (nextStep.delayDays || 1) * 86400000;
            await sql`UPDATE drip_enrollments SET step_index=${nextStepIdx}, next_send_at=${nextSendAt} WHERE id=${enroll.id}`.catch(()=>{});
          } else {
            await sql`UPDATE drip_enrollments SET status='completed' WHERE id=${enroll.id}`.catch(()=>{});
          }
          sent++;
        } catch(e) { console.error('[DRIP] Step error:', e.message); }
      }
      return res.json({ ok: true, processed: due.length, sent, skipped });
    } catch(err) { return res.status(500).json({ error: err.message }); }
  }

  // ── CAMPAIGN ANALYTICS (Feature 9 + 8 + 11) ────────────────────────────────
  if (type === "analytics") {
    try {
      await ensureTable();
      await ensureOptOutTable();
      const sql = getSql();

      // Per-campaign stats — one honest definition for every screen (see _report.js). Each source is
      // aggregated separately (the old side-by-side join multiplied opens by the number of leads).
      const campaigns = await require('./_report').campaignStats({ userId, isAdmin: userId === 'admin' || await isAdminSession(token) });

      // Overall totals — REAL campaigns only; internal test sends are listed but not added in.
      const real = campaigns.filter(c => !c.isTest);
      const totals = real.reduce((acc, c) => ({
        sent: acc.sent + c.sent, attempted: acc.attempted + c.attempted, failed: acc.failed + c.failed, skipped: acc.skipped + c.skipped, queued: acc.queued + c.queued,
        uniqueOpens: acc.uniqueOpens + c.uniqueOpens, uniqueClicks: acc.uniqueClicks + c.uniqueClicks, replies: acc.replies + c.replies,
        bounces: acc.bounces + c.bounces, unsubscribes: acc.unsubscribes + c.unsubscribes, interested: acc.interested + c.interested, notInterested: acc.notInterested + c.notInterested,
        proxyOpens: acc.proxyOpens + c.proxyOpens, totalOpens: acc.totalOpens + c.totalOpens, blockedOpens: acc.blockedOpens + c.blockedOpens, humanSignals: acc.humanSignals + c.humanSignals,
      }), { sent: 0, attempted: 0, failed: 0, skipped: 0, queued: 0, uniqueOpens: 0, uniqueClicks: 0, replies: 0, bounces: 0, unsubscribes: 0, interested: 0, notInterested: 0, proxyOpens: 0, totalOpens: 0, blockedOpens: 0, humanSignals: 0 });
      totals.campaignCount = real.length; totals.testCampaigns = campaigns.length - real.length;

      return res.json({ campaigns, totals });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── SEND TIME STATS (Feature 11) — best hour/day to send ─────────────────
  if (type === "send-time-stats") {
    try {
      await ensureTable();
      const sql = getSql();

      // Aggregate opens by hour of day and day of week (UTC timestamps in ms) — FILTERED BY USER
      const rows = await sql`
        SELECT
          EXTRACT(HOUR FROM to_timestamp(te.created_at / 1000.0))::int  AS hour,
          EXTRACT(DOW  FROM to_timestamp(te.created_at / 1000.0))::int  AS dow,
          COUNT(*) AS opens
        FROM tracking_events te
        JOIN campaigns c ON c.id = te.campaign_id
        WHERE te.event_type = 'open' AND te.created_at IS NOT NULL AND (te.is_bot IS NOT TRUE)
          AND (c.user_id = ${userId} OR ${userId} = 'admin')
        GROUP BY hour, dow
        ORDER BY opens DESC
      `.catch(() => []);

      // Hour totals
      const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, opens: 0 }));
      // Day totals (0=Sun … 6=Sat)
      const DAYS = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
      const byDow = Array.from({ length: 7 }, (_, d) => ({ dow: d, day: DAYS[d], opens: 0 }));

      rows.forEach(r => {
        const h = parseInt(r.hour); const d = parseInt(r.dow); const o = parseInt(r.opens) || 0;
        if (h >= 0 && h < 24) byHour[h].opens += o;
        if (d >= 0 && d < 7)  byDow[d].opens  += o;
      });

      const totalOpens = byHour.reduce((s, r) => s + r.opens, 0);

      // Best single slot
      const bestSlot = rows[0] ? {
        hour: parseInt(rows[0].hour),
        dow:  parseInt(rows[0].dow),
        day:  DAYS[parseInt(rows[0].dow)],
        opens: parseInt(rows[0].opens),
      } : null;

      // Best 3 hours
      const bestHours = [...byHour].sort((a, b) => b.opens - a.opens).slice(0, 3);
      const bestDays  = [...byDow].sort((a,  b) => b.opens  - a.opens).slice(0, 3);

      return res.json({ byHour, byDow, bestHours, bestDays, bestSlot, totalOpens });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── BOUNCE CHECKER — scan Gmail inbox for MAILER-DAEMON bounce emails ───────
  // Matches bounce Message-ID back to campaign_leads.message_id → marks BOUNCED.
  if (type === "check-bounces" && (req.method === "GET" || req.method === "POST")) {
    try {
      const sql = getSql();
      const { getAccessToken } = require('./_redis');
      const gmailUser = await require('./_redis').get('gmail:email').catch(() => null);
      if (!gmailUser) return res.json({ ok: false, reason: 'No Gmail account connected' });

      const accessToken = await getAccessToken(gmailUser).catch(() => null);
      if (!accessToken) return res.json({ ok: false, reason: 'Gmail token expired — reconnect in Settings' });

      // Search inbox for bounce emails from MAILER-DAEMON / Mail Delivery Subsystem
      const searchRes = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=from%3AMAILER-DAEMON+OR+from%3Apostmaster+OR+subject%3A%22Delivery+Status+Notification%22+OR+subject%3A%22Mail+delivery+failed%22+newer_than%3A7d&maxResults=50`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      const searchData = await searchRes.json().catch(() => ({}));
      const messages   = searchData.messages || [];
      let bounced = 0;

      for (const msg of messages) {
        try {
          // Fetch the full message to extract original Message-ID from bounce body
          const msgRes  = await fetch(
            `https://gmail.googleapis.com/gmail/v1/users/me/messages/${msg.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=X-Failed-Recipients&metadataHeaders=X-Original-Message-ID`,
            { headers: { Authorization: `Bearer ${accessToken}` } }
          );
          const msgData = await msgRes.json().catch(() => ({}));
          const headers = msgData.payload?.headers || [];

          // Extract failed recipient email from X-Failed-Recipients header or Subject
          const failedTo = headers.find(h => h.name === 'X-Failed-Recipients')?.value || null;
          const subject  = headers.find(h => h.name === 'Subject')?.value || '';
          const origMsgId = headers.find(h => h.name === 'X-Original-Message-ID')?.value || null;

          if (!failedTo && !origMsgId) continue;

          // Try to match by original Message-ID first, then by recipient email
          let updated = 0;
          if (origMsgId) {
            const r = await sql`
              UPDATE campaign_leads
              SET status = 'BOUNCED', failure_reason = ${'Delivery failed: ' + (subject || 'MAILER-DAEMON bounce')}
              WHERE message_id = ${origMsgId} AND status = 'SENT'
            `.catch(() => ({ count: 0 }));
            updated = r.count || 0;
          }
          if (!updated && failedTo) {
            const r = await sql`
              UPDATE campaign_leads
              SET status = 'BOUNCED', failure_reason = ${'Delivery failed: ' + (subject || 'MAILER-DAEMON bounce')}
              WHERE lead_email = ${failedTo} AND status = 'SENT'
                AND sent_at > ${Date.now() - 7 * 24 * 3600 * 1000}
            `.catch(() => ({ count: 0 }));
            updated = r.count || 0;
          }
          if (updated > 0) {
            bounced += updated;
            console.log(`📪 [BOUNCE] Marked ${updated} lead(s) as BOUNCED — recipient: ${failedTo || '?'}`);
          }
        } catch {}
      }

      return res.json({ ok: true, scanned: messages.length, bounced });
    } catch(err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── UNSUBSCRIBED LIST — read from the same opt-out table the send endpoints check ──────
  // (a normal user sees their own contacts, an admin sees everyone's)
  if (type === "unsubscribed-list") {
    try {
      const isAdmin = userId === "admin" || await isAdminSession(token);
      const unsubscribed = await listOptOuts({ userId, isAdmin });
      return res.json({ unsubscribed });
    } catch(err) {
      console.error("Unsubscribed list error:", err.message);
      return res.status(500).json({ error: err.message });
    }
  }

  // ── INTERESTED LIST (leads who clicked Interested in email) ──────────────────
  if (type === "interested-list") {
    try {
      await ensureTable();
      await ensureOptOutTable();
      const sql = getSql();
      await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS interest_action TEXT`.catch(() => {});

      // A normal user sees only their own campaigns' leads (an admin sees all) — this list used to
      // show everyone's. One row per lead (not per campaign), and anyone who has since opted out
      // is not "interested" any more.
      const isAdmin = userId === "admin" || await isAdminSession(token);
      const rows = await sql`
        SELECT DISTINCT ON (cl.lead_id)
          cl.lead_id,
          cl.lead_name  AS name,
          cl.lead_email AS email,
          cl.lead_company AS company,
          cl.campaign_id,
          cl.sent_at AS last_sent_at
        FROM campaign_leads cl
        LEFT JOIN campaigns c ON c.id = cl.campaign_id
        WHERE cl.interest_action = 'demo'
          AND (${isAdmin}::boolean OR coalesce(cl.user_id, c.user_id) = ${userId})
          AND NOT EXISTS (SELECT 1 FROM opt_outs o WHERE o.email_lc = lower(trim(coalesce(cl.lead_email, ''))))
        ORDER BY cl.lead_id, cl.sent_at DESC NULLS LAST
      `;

      const interested = rows.map(r => ({
        id:        r.lead_id,
        name:      r.name      || '',
        email:     r.email     || '',
        company:   r.company   || '',
        campaignId: r.campaign_id || '',
        lastSent:  r.last_sent_at,
      })).sort((a, b) => (Number(b.lastSent) || 0) - (Number(a.lastSent) || 0)).slice(0, 1000);

      return res.json({ interested });
    } catch (err) {
      console.error("Interested list error:", err.message);
      return res.status(500).json({ error: err.message });
    }
  }

  // ── DEBUG: Show what's in Redis for this user ──────────────────────────────
  if (type === "debug-redis") {
    try {
      const profilesKey = ns("crm:profiles", userId);
      const profilesRaw = await get(profilesKey);
      const profiles = profilesRaw ? JSON.parse(profilesRaw) : [];

      return res.json({
        userId,
        profilesKey,
        profiles,
        profiles_count: profiles.length,
        gmail_count: profiles.filter(p => p.type === 'gmail').length,
        smtp_count: profiles.filter(p => p.type === 'smtp').length,
      });
    } catch(err) {
      console.error("Debug redis error:", err.message);
      return res.status(500).json({ error: err.message });
    }
  }

  // ── DEBUG: Check unsubscribed data in database ──────────────────────────────
  if (type === "debug-unsubscribed") {
    try {
      await ensureTable();
      const sql = getSql();

      console.log(`🔍 [DEBUG-UNSUBSCRIBED] Checking database for user ${userId}`);

      // Check total UNSUBSCRIBED in campaign_leads
      const allUnsub = await sql`
        SELECT COUNT(*) as cnt FROM campaign_leads WHERE status = 'UNSUBSCRIBED'
      `.catch(() => []);

      console.log(`🔍 Total UNSUBSCRIBED in DB: ${allUnsub[0]?.cnt || 0}`);

      // Check campaigns for this user
      const userCampaigns = await sql`
        SELECT id, name, user_id FROM campaigns WHERE user_id = ${userId} OR user_id IS NULL LIMIT 10
      `.catch(() => []);

      console.log(`🔍 User campaigns: ${userCampaigns.length}`, userCampaigns);

      // Check UNSUBSCRIBED for this user's campaigns
      const userUnsub = await sql`
        SELECT COUNT(DISTINCT cl.lead_id) as cnt
        FROM campaign_leads cl
        JOIN campaigns c ON c.id = cl.campaign_id
        WHERE cl.status = 'UNSUBSCRIBED' AND (c.user_id = ${userId} OR ${userId} = 'admin')
      `.catch(() => []);

      console.log(`🔍 User's UNSUBSCRIBED: ${userUnsub[0]?.cnt || 0}`);

      return res.json({
        userId,
        total_unsubscribed_all: allUnsub[0]?.cnt || 0,
        user_campaigns: userCampaigns,
        user_unsubscribed: userUnsub[0]?.cnt || 0,
      });
    } catch(err) {
      console.error("Debug unsubscribed error:", err.message);
      return res.status(500).json({ error: err.message });
    }
  }

  // ── EMAIL USAGE (SMTP + Gmail per-profile daily send count) ──────────────────────────────
  if (type === "smtp-usage") {
    try {
      const sql = getSql();

      // Ensure sender_email column exists
      await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS sender_email TEXT`.catch(() => {});

      // Get all profiles for the user
      const profilesKey = ns("crm:profiles", userId);
      const profilesRaw = await get(profilesKey);
      const profiles = profilesRaw ? JSON.parse(profilesRaw) : [];
      console.log(`📊 [SMTP-USAGE] userId=${userId}, profilesKey=${profilesKey}, profiles count=${profiles.length}`);

      // Get today's start (midnight)
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      const todayMs = todayStart.getTime();

      // Count sends per profile (SMTP + Gmail)
      const activeProfiles = profiles.filter(p => p.active);
      console.log(`📊 [SMTP-USAGE] activeProfiles count=${activeProfiles.length}`);

      const usage = [];
      let totalSent = 0;
      let totalCap = 0;

      for (const profile of activeProfiles) {
        const dailyCap = profile.dailyCap || (profile.type === 'gmail' ? 500 : 50);
        const senderEmail = profile.user || profile.email;

        // Count sends for this profile today
        const rows = await sql`
          SELECT COUNT(*) as cnt
          FROM campaign_leads
          WHERE (sender_email = ${senderEmail} OR (sender_email = '' AND status = 'SENT'))
            AND sent_at > ${todayMs}
            AND status IN ('SENT', 'REPLIED', 'FAILED', 'BOUNCED')
        `.catch(() => [{ cnt: 0 }]);

        const sent = parseInt(rows[0]?.cnt || 0);
        const remaining = Math.max(0, dailyCap - sent);
        const percentage = dailyCap > 0 ? Math.round((sent / dailyCap) * 100) : 0;

        usage.push({
          id: profile.id,
          name: profile.name,
          type: profile.type,
          email: senderEmail,
          sent,
          limit: dailyCap,
          remaining,
          percentage,
          active: profile.active,
        });

        totalSent += sent;
        totalCap += dailyCap;
      }

      const totalPercentage = totalCap > 0 ? Math.round((totalSent / totalCap) * 100) : 0;

      const response = {
        profiles: usage,
        total: {
          sent: totalSent,
          limit: totalCap,
          remaining: Math.max(0, totalCap - totalSent),
          percentage: totalPercentage,
        },
      };
      console.log(`📊 [SMTP-USAGE] Returning ${usage.length} profiles, total: ${totalSent}/${totalCap}`);
      if (usage.length > 0) {
        console.log(`📊 [SMTP-USAGE] First profile:`, usage[0]);
      }
      return res.json(response);
    } catch(err) {
      console.error("Email usage error:", err.message);
      return res.status(500).json({ error: err.message });
    }
  }

  // ── LEAD SAVE AUDIT LOG ─────────────────────────────────────────────────────
  if (type === "lead-save-audit") {
    try {
      const sql = getSql();
      await sql`CREATE TABLE IF NOT EXISTS lead_save_audit (
        id SERIAL PRIMARY KEY,
        user_id TEXT,
        prev_count INT,
        new_count INT,
        diff INT,
        ip TEXT,
        user_agent TEXT,
        saved_at BIGINT
      )`.catch(()=>{});
      const rows = await sql`
        SELECT id, user_id, prev_count, new_count, diff, ip, user_agent, saved_at
        FROM lead_save_audit
        ORDER BY saved_at DESC
        LIMIT 100
      `.catch(()=>[]);
      return res.json({ audit: rows.map(r => ({
        id:         r.id,
        userId:     r.user_id,
        prevCount:  r.prev_count,
        newCount:   r.new_count,
        diff:       r.diff,
        ip:         r.ip,
        userAgent:  r.user_agent,
        savedAt:    r.saved_at,
        savedAtHuman: r.saved_at ? new Date(parseInt(r.saved_at)).toISOString() : null,
      })) });
    } catch(err) {
      return res.status(500).json({ error: err.message });
    }
  }

  res.status(400).json({ error: "Invalid type" });
};
