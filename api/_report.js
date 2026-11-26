// api/_report.js — honest per-campaign delivery and engagement numbers (shared module, not a route).
//
// What each number means (the UI prints these words next to the numbers):
//   attempted   emails the CRM tried to send (everything that is no longer queued)
//   accepted    the mail server ACCEPTED the message — this is not proof it reached the inbox
//   failed      the send failed (the address is then never mailed again)
//   bounced     the mail server rejected the address
//   skipped     not sent on purpose (opted out, on hold, failed before …)
//   queued      still waiting (paused campaign, daily cap reached) — a temporary delay, not a failure
//   replies     a reply from the person was found in the mailbox — a HUMAN signal
//   interested / notInterested   the person pressed a button in the email — a HUMAN signal
//   clicks      link clicks, scanner hits already removed
//   opens       image loads, scanner hits already removed. An "open" is NOT a confirmed human read:
//                 proxyOpens  loaded through Gmail's image proxy (Gmail fetches the image for the reader;
//                             normally when they open the mail, but it tells us nothing more)
//                 directOpens loaded straight from a mail program
//                 blockedOpens hits recognised as scanners/bots — never counted anywhere
//
// Each source table is aggregated on its own and then joined: the old query joined campaign_leads and
// tracking_events to the campaign side by side, which multiplied "total opens" by the number of leads.

const { getSql } = require("./_db");

const PROXY = "googleimageproxy|ggpht\\.com";

// Stats for one campaign (campaignId) or the newest 50 of a user (admin: everyone's).
async function campaignStats({ userId, isAdmin, campaignId = null }) {
  const sql = getSql();
  await sql`ALTER TABLE campaign_leads ADD COLUMN IF NOT EXISTS interest_action TEXT`.catch(() => {});
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS is_test BOOLEAN DEFAULT false`.catch(() => {});
  const rows = await sql`
    WITH cl AS (
      SELECT campaign_id,
        COUNT(*) FILTER (WHERE status NOT IN ('PENDING','QUEUED'))::int                  AS attempted,
        COUNT(DISTINCT lead_id) FILTER (WHERE status IN ('SENT','REPLIED'))::int         AS accepted,
        COUNT(DISTINCT lead_id) FILTER (WHERE status = 'FAILED')::int                    AS failed,
        COUNT(DISTINCT lead_id) FILTER (WHERE status = 'BOUNCED')::int                   AS bounced,
        COUNT(DISTINCT lead_id) FILTER (WHERE status = 'SKIPPED')::int                   AS skipped,
        COUNT(DISTINCT lead_id) FILTER (WHERE status IN ('PENDING','QUEUED'))::int       AS queued,
        COUNT(DISTINCT lead_id) FILTER (WHERE status = 'REPLIED')::int                   AS replies,
        COUNT(DISTINCT lead_id) FILTER (WHERE interest_action = 'demo')::int             AS interested,
        COUNT(DISTINCT lead_id) FILTER (WHERE interest_action = 'unsub')::int            AS not_interested,
        COUNT(DISTINCT lead_id) FILTER (WHERE status = 'UNSUBSCRIBED' OR EXISTS (SELECT 1 FROM opt_outs o WHERE o.email_lc = lower(trim(lead_email))))::int AS unsubscribes,
        MAX(sent_at) AS last_sent_at, MIN(NULLIF(subject, '')) AS subject_preview
      FROM campaign_leads GROUP BY campaign_id
    ), te AS (
      SELECT campaign_id,
        COUNT(DISTINCT lead_id) FILTER (WHERE event_type = 'open'  AND is_bot IS NOT TRUE)::int                                                    AS unique_opens,
        COUNT(*)                FILTER (WHERE event_type = 'open'  AND is_bot IS NOT TRUE)::int                                                    AS total_opens,
        COUNT(*)                FILTER (WHERE event_type = 'open'  AND is_bot IS NOT TRUE AND coalesce(user_agent, '') ~* ${PROXY})::int            AS proxy_opens,
        COUNT(DISTINCT lead_id) FILTER (WHERE event_type = 'open'  AND is_bot IS NOT TRUE AND NOT (coalesce(user_agent, '') ~* ${PROXY}))::int     AS direct_open_leads,
        COUNT(*)                FILTER (WHERE event_type = 'open'  AND is_bot IS TRUE)::int                                                        AS blocked_opens,
        COUNT(DISTINCT lead_id) FILTER (WHERE event_type = 'click' AND is_bot IS NOT TRUE)::int                                                    AS unique_clicks,
        COUNT(*)                FILTER (WHERE event_type = 'click' AND is_bot IS NOT TRUE)::int                                                    AS total_clicks,
        COUNT(*)                FILTER (WHERE event_type = 'click' AND is_bot IS TRUE)::int                                                        AS blocked_clicks
      FROM tracking_events WHERE campaign_id IS NOT NULL GROUP BY campaign_id
    )
    SELECT c.id, c.name, c.created_at, c.status AS campaign_status, c.user_id, coalesce(c.is_test, false) AS is_test, c.target, c.sender, c.scheduled_at,
           cl.*, te.unique_opens, te.total_opens, te.proxy_opens, te.direct_open_leads, te.blocked_opens, te.unique_clicks, te.total_clicks, te.blocked_clicks
    FROM campaigns c
    LEFT JOIN cl ON cl.campaign_id = c.id
    LEFT JOIN te ON te.campaign_id = c.id
    WHERE (${!!isAdmin}::boolean OR c.user_id = ${userId}) AND (${campaignId}::text IS NULL OR c.id = ${campaignId})
    ORDER BY cl.last_sent_at DESC NULLS LAST, c.created_at DESC
    LIMIT 50`;

  const n = v => parseInt(v) || 0, pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : 0);
  return rows.map(r => {
    const accepted = n(r.accepted), uOpens = n(r.unique_opens), tOpens = n(r.total_opens), proxy = n(r.proxy_opens);
    const humanSignals = n(r.replies) + n(r.interested) + n(r.not_interested) + n(r.unique_clicks);
    return {
      id: r.id, name: r.name, status: r.campaign_status, isTest: !!r.is_test, owner: r.user_id, target: r.target, sender: r.sender,
      createdAt: r.created_at, lastSentAt: r.last_sent_at, subjectPreview: r.subject_preview || "",
      attempted: n(r.attempted), accepted, failed: n(r.failed), bounced: n(r.bounced), skipped: n(r.skipped), queued: n(r.queued),
      replies: n(r.replies), interested: n(r.interested), notInterested: n(r.not_interested), unsubscribes: n(r.unsubscribes),
      uniqueOpens: uOpens, totalOpens: tOpens, proxyOpens: proxy, directOpens: tOpens - proxy, directOpenLeads: n(r.direct_open_leads), blockedOpens: n(r.blocked_opens),
      uniqueClicks: n(r.unique_clicks), totalClicks: n(r.total_clicks), blockedClicks: n(r.blocked_clicks),
      humanSignals,
      // old field names, kept for existing screens
      sent: accepted, bounces: n(r.bounced),
      openRate: pct(uOpens, accepted), clickRate: pct(n(r.unique_clicks), accepted), replyRate: pct(n(r.replies), accepted), bounceRate: pct(n(r.bounced), n(r.attempted)), unsubRate: pct(n(r.unsubscribes), accepted),
    };
  });
}

module.exports = { campaignStats };
