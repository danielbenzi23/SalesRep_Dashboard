// /api/sales-data — returns Today-tab data for one rep
// Query: ?ownerId=X (admin/manager only; sales role is forced to their own owner)
// Auth: cookie via lib/auth

import {
  verifyAuthCookie,
  EMAIL_TO_OWNER_ID,
  OWNER_ID_TO_NAME,
  REP_ANNUAL_QUOTA
} from '../lib/auth.js';
import { fetchRepGoals } from '../lib/rep-goals.js';
import { clientMeetingIds } from '../lib/client-meetings.js';
import { fetchTeamOverview } from '../lib/team-overview.js';
import { hsGate, MAX_RETRIES, retryDelay, cached } from '../lib/hs-limit.js';

const DS_PIPELINE = '23928898';

// The DS sales team, and only them. Everything owned by Partner Success
// (Chris Hart, Sharon Peacock, Beto, Woody, David Cook) is excluded from the
// Forms and Lead-journey views — those are demand-gen views, and PS-owned
// contacts are existing customers, not new leads.
// Jay · Michael · Charles · Drew
const DS_SALES_OWNERS = new Set(['118972528', '84179396', '90988586', '30458491']);

// The whole-team selection. A sentinel rather than an empty ownerId, so that
// "no rep chosen" and "every rep chosen" cannot be confused by any caller.
const ALL_REPS = '__all__';
const MAIN_CACHE = new Map();   // ownerId -> { t, payload }
// Read from OWNER_ID_TO_NAME, not DS_SALES_OWNERS: that set is missing Cody
// (80532547), so using it here would silently drop a rep from the team totals.
const ALL_REP_IDS = () => Object.keys(OWNER_ID_TO_NAME);

// Unassigned contacts stay visible: a brand-new form fill has no owner yet,
// and hiding it would hide exactly the leads that need routing.
const isDsSalesOwned = ownerId => !ownerId || DS_SALES_OWNERS.has(String(ownerId));

// ===== WEBINAR CLASSIFICATION =====
// Offline sources are free text in HubSpot (source_event / source_name), so a
// keyword match cannot decide this on its own: "McAllister & Quinn" is a
// co-hosted webinar and contains no clue that says so, while "NACAC Conference
// 2024" and "AACRAO Booth Visit" are conferences that a loose rule would happily
// swallow. So the offline side is an EXPLICIT allowlist, verified against the
// full value vocabulary in the portal (3,602 tagged contacts).
//
// TO ADD A NEW WEBINAR: paste the exact source_event / source_name string here.
// Match is exact and case-sensitive — HubSpot stores these verbatim.
const WEBINAR_SOURCES = new Set([
  'Webinar Simulive',
  'McAllister & Quinn',                 // partner co-hosted — no keyword in the name
  'Dr Grawe Session 1 Webinar Q3 2025',
  'Webinar Dr Grawe 2',
  'David Hatami Webinar AI Ep1',
  'NACCAP Webinar Sep 2025',
  'LinkedIn Event'                      // confirmed by Daniel — LinkedIn Live counts
]);

// Deliberately NOT webinars, kept here so nobody re-adds them by accident:
// NACAC Conference 2024 · NACCAP Q2 2025 · NACCAP · AICCU Annual Meeting 2025
// AACRAO TT Q3 2025 · AACRAO Booth Visit · AACRAO Promotion Offer (events/booths)
// Apollo · Salesforge · Hubspot · DegreeSight (tools and internal)
// Organic Social · Social Media · SocialMedia · LinkedIn (channels)
// TFA FORM · CONSULTATION REQUEST (inbound forms)

const WEBINAR_RE = /webinar/i;

// Offline fields use the exact allowlist, plus a keyword fallback so a NEW
// webinar named "…Webinar…" is caught before anyone edits the list.
const offlineWebinar = p =>
  WEBINAR_SOURCES.has(p.source_event || '') ||
  WEBINAR_SOURCES.has(p.source_name || '') ||
  WEBINAR_RE.test(p.source_event || '') ||
  WEBINAR_RE.test(p.source_name || '');

// Conversion and UTM fields keep the keyword rule — web registrations are
// named descriptively, so a keyword is safe there.
const isWebinarProps = p =>
  offlineWebinar(p) ||
  WEBINAR_RE.test(p.first_conversion_event_name || '') ||
  WEBINAR_RE.test(p.recent_conversion_event_name || '') ||
  WEBINAR_RE.test(p.utm_campaign || '') ||
  WEBINAR_RE.test(p.utm_content || '');

// Why a row was classified as a webinar — lets you audit the tab instead of
// trusting it.
const webinarReasonOf = p =>
  !isWebinarProps(p) ? null
  : (WEBINAR_SOURCES.has(p.source_event || '') || WEBINAR_SOURCES.has(p.source_name || '')) ? 'allowlist'
  : offlineWebinar(p) ? 'offline keyword'
  : 'conversion/utm keyword';

// WHICH value made this a webinar. 80 contacts carry BOTH source_event and
// source_name — e.g. met at NACAC, later attended a webinar — so grouping the
// webinar view by source_event would label a real webinar lead "NACAC
// Conference 2024". Always report the field that actually matched.
const webinarSourceOf = p => {
  const cands = [p.source_event, p.source_name].filter(Boolean);
  return cands.find(v => WEBINAR_SOURCES.has(v))
      || cands.find(v => WEBINAR_RE.test(v))
      || [p.first_conversion_event_name, p.recent_conversion_event_name, p.utm_campaign, p.utm_content]
           .filter(Boolean).find(v => WEBINAR_RE.test(v))
      || null;
};

const STAGE_PROBABILITY = {
  '56188255': 0.05, '56188256': 0.25, '56188257': 0.50,
  '1301242997': 0.20, '85090957': 0.90, '56188260': 1.00, '70398793': 0.01, '56188261': 0.00
};
const STAGE_NAMES = {
  '56188255': 'Qualify', '56188256': 'Discovery', '56188257': 'Quote',
  '1301242997': 'Driving to Close', '85090957': 'Contract',
  '56188260': 'Closed won', '70398793': 'Go to Green House', '56188261': 'Closed lost'
};
const WON_STAGE_IDS = ['56188260'];
// Emails the rep sent. HubSpot also logs the replies that land in their inbox
// as emails, and those were more than half of the raw count.
const SENT_ONLY = [{ propertyName: 'hs_email_direction', operator: 'EQ', value: 'EMAIL' }];
const LOST_STAGE_IDS = ['56188261'];
const STALE_DAYS = 14;            // deal hasn't been touched in N days
const HOT_PROB_THRESHOLD = 0.85;  // Contract stage

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function hsSearch(token, objectType, body, attempt = 0) {
  await hsGate();
  const r = await fetch(`https://api.hubapi.com/crm/v3/objects/${objectType}/search`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (r.status === 429 && attempt < MAX_RETRIES) {
    await sleep(retryDelay(attempt));
    return hsSearch(token, objectType, body, attempt + 1);
  }
  if (!r.ok) {
    const t = await r.text();
    throw new Error(`HubSpot ${objectType} ${r.status}: ${t.slice(0, 200)}`);
  }
  return r.json();
}

async function fetchAll(token, objectType, filters, properties, sorts = null, maxPages = 5) {
  const out = [];
  let after;
  for (let p = 0; p < maxPages; p++) {
    const body = { filterGroups: [{ filters }], properties, limit: 100 };
    if (sorts) body.sorts = sorts;
    if (after) body.after = after;
    const r = await hsSearch(token, objectType, body);
    for (const it of (r.results || [])) out.push(it);
    if (!r.paging?.next?.after) break;
    after = r.paging.next.after;
  }
  return out;
}

// Associated object ids (e.g. deals for a contact)
async function hsAssociations(token, fromType, fromId, toType) {
  const r = await fetch(`https://api.hubapi.com/crm/v4/objects/${fromType}/${fromId}/associations/${toType}?limit=25`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!r.ok) return [];
  const j = await r.json();
  return (j.results || []).map(x => x.toObjectId);
}

// Batch-read records by id
async function hsBatchRead(token, objectType, ids, properties) {
  if (!ids || !ids.length) return [];
  const r = await fetch(`https://api.hubapi.com/crm/v3/objects/${objectType}/batch/read`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputs: ids.slice(0, 50).map(id => ({ id: String(id) })), properties })
  });
  if (!r.ok) return [];
  const j = await r.json();
  return (j.results || []).map(x => ({ id: x.id, ...x.properties }));
}

function quarterRange(d = new Date()) {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const qStartMonth = Math.floor(m / 3) * 3;
  const start = new Date(Date.UTC(y, qStartMonth, 1));
  const end = new Date(Date.UTC(y, qStartMonth + 3, 0, 23, 59, 59));
  const qName = `Q${Math.floor(m / 3) + 1} ${y}`;
  return { start, end, name: qName };
}
// Quarter N steps away from the one containing `d`. offset -1 = last quarter,
// +1 = next. Month arithmetic with UTC handles the year rollover on its own.
function quarterRangeOffset(offset = 0, d = new Date()) {
  const qStartMonth = Math.floor(d.getUTCMonth() / 3) * 3 + offset * 3;
  const anchor = new Date(Date.UTC(d.getUTCFullYear(), qStartMonth, 1));
  return quarterRange(anchor);
}

function yearStart(d = new Date()) {
  return new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
}
function startOfDayUTC(d = new Date()) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
function endOfDayUTC(d = new Date()) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59, 59));
}
function endOfWeekUTC(d = new Date()) {
  // Week ends Saturday
  const day = d.getUTCDay();
  const add = 6 - day;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + add, 23, 59, 59));
}
function daysBetween(a, b) {
  return Math.floor((b - a) / (1000 * 60 * 60 * 24));
}

// ============================================================
// Camada 1/2: Sales Today AI payload (rep score + confidence
// + team rank + Claude "3 things to do today" bullets)
// ============================================================

function pctClamp(x) { return Math.max(0, Math.min(100, Math.round(x))); }

function computeRepHealth({ openDeals, wonYtdCount, wonYtdRevenue, lostYtdCount, activityMonth, tasksOverdueCount, staleDeals, quota }) {
  // 0..30 pts: coverage vs remaining quota
  const remaining = Math.max(0, quota - wonYtdRevenue);
  const weightedPipe = openDeals.reduce((s, d) => {
    const a = parseFloat(d.amount || 0);
    const p = STAGE_PROBABILITY[d.dealstage] ?? 0.1;
    return s + a * p;
  }, 0);
  const coverage = remaining > 0 ? weightedPipe / remaining : (weightedPipe > 0 ? 2 : 0);
  const covPts = Math.max(0, Math.min(30, (coverage - 0.5) * 30));

  // 0..25 pts: quota attainment YTD
  const attain = quota > 0 ? wonYtdRevenue / quota : 0;
  const attainPts = Math.max(0, Math.min(25, attain * 50));

  // 0..20 pts: win rate
  const closed = wonYtdCount + lostYtdCount;
  const wr = closed > 0 ? wonYtdCount / closed : 0;
  const wrPts = Math.max(0, Math.min(20, wr * 40));

  // 0..15 pts: activity level (30d): normalize to ~80 activities/mo = 15 pts
  const actPts = Math.max(0, Math.min(15, (activityMonth / 80) * 15));

  // 0..10 pts: hygiene (inverse of overdue + stale)
  const hygienePenalty = Math.min(10, (tasksOverdueCount * 0.5) + (staleDeals * 0.7));
  const hygienePts = Math.max(0, 10 - hygienePenalty);

  const score = pctClamp(covPts + attainPts + wrPts + actPts + hygienePts);
  const status = score >= 75 ? 'good' : score >= 55 ? 'warn' : 'bad';
  return {
    score, status,
    breakdown: {
      coverage: Math.round(coverage * 100) / 100,
      coveragePts: Math.round(covPts),
      quotaAttainPct: Math.round(attain * 100),
      quotaAttainPts: Math.round(attainPts),
      winRate: Math.round(wr * 100),
      winRatePts: Math.round(wrPts),
      activityMonth,
      activityPts: Math.round(actPts),
      hygienePts: Math.round(hygienePts),
      tasksOverdue: tasksOverdueCount,
      staleDeals
    },
    weightedPipe: Math.round(weightedPipe),
    remaining: Math.round(remaining)
  };
}

function computeRepConfidence({ wonYtdRevenue, weightedPipe, quota }) {
  const projected = wonYtdRevenue + weightedPipe;
  const pct = quota > 0 ? Math.min(100, Math.round((projected / quota) * 100)) : 0;
  // Hit prob logistic on coverage
  const cov = quota > 0 ? projected / quota : 0;
  const hit = Math.round(Math.min(0.99, 1 / (1 + Math.exp(-2.2 * (cov - 1)))) * 100);
  return { pct, hit, projected: Math.round(projected), quota };
}

async function claudeTodos(payload) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  const prompt = `You are a friendly, direct sales coach. Given today's snapshot for a sales rep, produce 3 to 5 concrete todos for TODAY. Each ≤ 20 words, imperative form, action-first ("Follow up with…", "Book…", "Send…"). Use deal names and stage names when helpful. No preamble.

Snapshot:
${JSON.stringify(payload, null, 2)}

Return valid JSON only:
{"todos": ["…", "…", "…"]}`;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-haiku-4-5',
        max_tokens: 700,
        messages: [{ role: 'user', content: prompt }]
      })
    });
    if (!r.ok) return null;
    const j = await r.json();
    const txt = j.content?.[0]?.text || '';
    const m = txt.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const parsed = JSON.parse(m[0]);
    return Array.isArray(parsed.todos) ? parsed.todos.slice(0, 5) : null;
  } catch (e) {
    console.error('[claude todos]', e.message);
    return null;
  }
}

async function todayAiHandler({ hsToken, ownerId, ownerName, annualQuota, res }) {
  try {
    const now = new Date();
    const yStart = yearStart(now).toISOString();
    const staleCutoff = new Date(now.getTime() - STALE_DAYS * 86400000).toISOString();
    const monthAgo = new Date(now.getTime() - 30 * 86400000).toISOString();
    const todayEnd = endOfDayUTC(now).toISOString();
    const nowIso = now.toISOString();

    const ownerFilter = { propertyName: 'hubspot_owner_id', operator: 'EQ', value: ownerId };
    const pipelineFilter = { propertyName: 'pipeline', operator: 'EQ', value: DS_PIPELINE };
    const allOwners = { propertyName: 'hubspot_owner_id', operator: 'IN', values: Object.keys(OWNER_ID_TO_NAME) };

    const countEng = async (obj, dateProp, from, to) =>
      (await hsSearch(hsToken, obj, {
        filterGroups: [{ filters: [ownerFilter, { propertyName: dateProp, operator: 'BETWEEN', value: from, highValue: to }] }],
        limit: 1, properties: []
      })).total || 0;

    const [
      openDealsResp, wonYtdResp, lostYtdResp, tasksOverdueResp,
      calls30d, emails30d, meetings30d, tasks30d,
      teamWonYtdResp
    ] = await Promise.all([
      fetchAll(hsToken, 'deals', [pipelineFilter, ownerFilter,
        { propertyName: 'dealstage', operator: 'NOT_IN', values: [...WON_STAGE_IDS, ...LOST_STAGE_IDS] }
      ], ['dealname', 'amount', 'dealstage', 'closedate', 'notes_last_contacted', 'hs_lastmodifieddate'], null, 5),
      fetchAll(hsToken, 'deals', [pipelineFilter, ownerFilter,
        { propertyName: 'dealstage', operator: 'IN', values: WON_STAGE_IDS },
        { propertyName: 'closedate', operator: 'GTE', value: yStart }
      ], ['amount', 'closedate'], null, 5),
      fetchAll(hsToken, 'deals', [pipelineFilter, ownerFilter,
        { propertyName: 'dealstage', operator: 'IN', values: LOST_STAGE_IDS },
        { propertyName: 'closedate', operator: 'GTE', value: yStart }
      ], ['amount', 'closedate'], null, 5),
      fetchAll(hsToken, 'tasks', [ownerFilter,
        { propertyName: 'hs_task_status', operator: 'NEQ', value: 'COMPLETED' },
        { propertyName: 'hs_timestamp', operator: 'LTE', value: todayEnd }
      ], ['hs_task_subject', 'hs_task_priority', 'hs_timestamp'], null, 2),
      countEng('calls', 'hs_timestamp', monthAgo, nowIso),
      countEng('emails', 'hs_timestamp', monthAgo, nowIso),
      countEng('meetings', 'hs_meeting_start_time', monthAgo, nowIso),
      countEng('tasks', 'hs_timestamp', monthAgo, nowIso),
      fetchAll(hsToken, 'deals', [pipelineFilter, allOwners,
        { propertyName: 'dealstage', operator: 'IN', values: WON_STAGE_IDS },
        { propertyName: 'closedate', operator: 'GTE', value: yStart }
      ], ['amount', 'hubspot_owner_id'], null, 5)
    ]);

    const openDeals = openDealsResp.map(d => d.properties);
    const wonYtd = wonYtdResp.map(d => d.properties);
    const lostYtd = lostYtdResp.map(d => d.properties);
    const tasksOverdue = tasksOverdueResp.map(t => t.properties);
    const wonYtdRevenue = wonYtd.reduce((s, d) => s + parseFloat(d.amount || 0), 0);
    const activityMonth = calls30d + emails30d + meetings30d + tasks30d;
    const staleDeals = openDeals.filter(d => {
      const last = d.notes_last_contacted || d.hs_lastmodifieddate;
      return !last || new Date(last).toISOString() < staleCutoff;
    }).length;

    const health = computeRepHealth({
      openDeals, wonYtdCount: wonYtd.length, wonYtdRevenue,
      lostYtdCount: lostYtd.length, activityMonth,
      tasksOverdueCount: tasksOverdue.length, staleDeals, quota: annualQuota
    });
    const confidence = computeRepConfidence({
      wonYtdRevenue, weightedPipe: health.weightedPipe, quota: annualQuota
    });

    // Team rank
    const teamRevenue = {};
    for (const d of teamWonYtdResp) {
      const p = d.properties;
      const oid = p.hubspot_owner_id;
      teamRevenue[oid] = (teamRevenue[oid] || 0) + parseFloat(p.amount || 0);
    }
    const teamRows = Object.keys(OWNER_ID_TO_NAME).map(id => ({
      ownerId: id,
      name: OWNER_ID_TO_NAME[id],
      wonRevenue: Math.round(teamRevenue[id] || 0)
    }));
    teamRows.sort((a, b) => b.wonRevenue - a.wonRevenue);
    const rankedTeam = teamRows.map((r, i) => ({ ...r, rank: i + 1 }));
    const myRank = rankedTeam.find(r => r.ownerId === ownerId) || { rank: null, wonRevenue: 0 };

    const insightPayload = {
      rep: ownerName, quota: annualQuota, wonYtd: Math.round(wonYtdRevenue),
      wonCount: wonYtd.length, lostCount: lostYtd.length,
      openDeals: openDeals.length, staleDeals, tasksOverdue: tasksOverdue.length,
      activityMonth, weightedPipe: health.weightedPipe,
      healthScore: health.score, confidencePct: confidence.pct,
      teamRank: myRank.rank, teamSize: rankedTeam.length,
      // Top 3 open deals as prompt context
      topOpenDeals: openDeals
        .slice()
        .sort((a, b) => parseFloat(b.amount || 0) - parseFloat(a.amount || 0))
        .slice(0, 3)
        .map(d => ({ name: d.dealname, amount: parseFloat(d.amount || 0), stage: STAGE_NAMES[d.dealstage] || d.dealstage })),
      overdueTaskSample: tasksOverdue.slice(0, 3).map(t => ({ subject: t.hs_task_subject, priority: t.hs_task_priority }))
    };
    const todos = await claudeTodos(insightPayload);

    return res.status(200).json({
      rep: { ownerId, name: ownerName, quota: annualQuota },
      health,
      confidence,
      teamRank: { rank: myRank.rank, size: rankedTeam.length, myWon: myRank.wonRevenue },
      leaderboard: rankedTeam.map(r => ({
        rank: r.rank, name: r.name, wonRevenue: r.wonRevenue, isMe: r.ownerId === ownerId
      })),
      todos: todos || [],
      _fallback: !todos ? 'Claude did not return todos (missing key, timeout, or parse error)' : null,
      generatedAt: new Date().toISOString()
    });
  } catch (err) {
    console.error('[today_ai]', err);
    return res.status(500).json({ error: err.message || 'today_ai failed' });
  }
}

// Series for the My pipeline charts: won dollars by month against the monthly
// share of quota, and per-quarter outcomes with the median days from created
// to closed won. Year to date, from deals already fetched for the page.
function buildPipelineTrends({ wonYtdArr, lostYtdArr, annualQuota, now }) {
  const year = now.getUTCFullYear();
  const months = [];
  for (let m = 0; m <= now.getUTCMonth(); m++) {
    months.push({ month: `${year}-${String(m + 1).padStart(2, '0')}`, won: 0, won_count: 0 });
  }
  const quarters = {};
  const q = t => {
    const d = new Date(t); const k = `Q${Math.floor(d.getUTCMonth() / 3) + 1}`;
    return quarters[k] || (quarters[k] = { quarter: k, won: 0, lost: 0, won_amount: 0, cycle: [] });
  };
  for (const d of wonYtdArr) {
    const t = Date.parse(d.closedate || ''); if (!Number.isFinite(t)) continue;
    const dt = new Date(t); if (dt.getUTCFullYear() !== year) continue;
    const amount = parseFloat(d.amount) || 0;
    const row = months[dt.getUTCMonth()];
    if (row) { row.won += amount; row.won_count += 1; }
    const qr = q(t); qr.won += 1; qr.won_amount += amount;
    const c = Date.parse(d.createdate || '');
    if (Number.isFinite(c) && t >= c) qr.cycle.push((t - c) / 86400000);
  }
  for (const d of lostYtdArr) {
    const t = Date.parse(d.closedate || ''); if (!Number.isFinite(t)) continue;
    if (new Date(t).getUTCFullYear() !== year) continue;
    q(t).lost += 1;
  }
  const median = arr => {
    if (!arr.length) return null;
    const v = arr.slice().sort((a, b) => a - b); const mid = Math.floor(v.length / 2);
    return Math.round(v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2);
  };
  return {
    monthly: months,
    monthly_quota: annualQuota > 0 ? annualQuota / 12 : null,
    quarters: Object.keys(quarters).sort().map(k => {
      const r = quarters[k]; const decided = r.won + r.lost;
      return { quarter: k, won: r.won, lost: r.lost, won_amount: r.won_amount,
        win_rate: decided ? r.won / decided : null, median_days_to_win: median(r.cycle), cycle_deals: r.cycle.length };
    })
  };
}


export default async function handler(req, res) {
  const token = process.env.DASHBOARD_TOKEN;
  const hsToken = process.env.HUBSPOT_TOKEN;
  if (!token || !hsToken) {
    return res.status(500).json({ error: 'DASHBOARD_TOKEN or HUBSPOT_TOKEN not set' });
  }

  // Auth
  const cookies = req.headers.cookie || '';
  const m = cookies.match(/(?:^|;\s*)auth=([^;]+)/);
  const user = m ? await verifyAuthCookie(m[1], token) : null;
  if (!user) return res.status(401).json({ error: 'Not authenticated' });

  // Team overview: one row per rep plus a total. Open to every signed-in
  // user, reps included, so each rep sees where they stand next to the team.
  if (new URL(req.url, `http://${req.headers.host || 'x'}`).searchParams.get('action') === 'team_overview') {
    try {
      const report = await cached('team_overview', 5 * 60000,
        () => fetchTeamOverview(hsToken, ALL_REP_IDS(), OWNER_ID_TO_NAME, STAGE_PROBABILITY));
      // The same table for every signed-in user, so the edge may keep it:
      // served instantly for 5 minutes, then refreshed in the background
      // while the last copy is still shown. Sign-in is checked before the
      // edge cache, in middleware.js.
      res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=1800');
      return res.status(200).json(report);
    } catch (e) {
      return res.status(502).json({ error: 'team_overview_failed', detail: String(e.message || e) });
    }
  }

  // Resolve owner
  let ownerId;
  if (user.role === 'sales') {
    ownerId = EMAIL_TO_OWNER_ID[user.email];
    if (!ownerId) return res.status(403).json({ error: 'Your email is not mapped to a HubSpot owner' });
  } else {
    // admin/manager — can pass ?ownerId; with none, the whole team
    const url = new URL(req.url, `http://${req.headers.host || 'x'}`);
    const requested = url.searchParams.get('ownerId');
    ownerId = requested === ALL_REPS ? ALL_REPS
            : (requested && OWNER_ID_TO_NAME[requested]) ? requested
            : ALL_REPS;
  }
  // Whole-team view. Everything that is a sum (pipeline, activity counts, won
  // and lost, quota) adds up across the five reps. Everything that is about one
  // person — logging an activity on their behalf, their rank against the team,
  // their personal to-do list — cannot, and says so rather than guessing.
  const isAllReps = ownerId === ALL_REPS;

  // Early route: Drew's activity goals (new deals per week, open deals, Quote or later).
  // One rep, or every rep when the whole team is selected.
  if (new URL(req.url, `http://${req.headers.host || 'x'}`).searchParams.get('action') === 'rep_goals') {
    try {
      const ids = isAllReps ? ALL_REP_IDS() : [ownerId];
      const report = await cached('rep_goals:' + ids.join(','), 3 * 60000,
        () => fetchRepGoals(hsToken, ids, OWNER_ID_TO_NAME));
      res.setHeader('Cache-Control', 'private, max-age=120');
      return res.status(200).json(report);
    } catch (e) {
      return res.status(502).json({ error: 'rep_goals_failed', detail: String(e.message || e) });
    }
  }

  // Early route: Today AI hero payload (rep health + confidence + rank + Claude todos)
  const urlObj = new URL(req.url, `http://${req.headers.host || 'x'}`);
  if (urlObj.searchParams.get('action') === 'today_ai') {
    // This payload is a rep's health score, their rank against the team and
    // their own three things to do today. None of those exist for "everyone".
    // Returning a clear refusal lets the UI hide the hero; returning zeros
    // would have drawn a score of 0 and a rank of null as if they were real.
    if (isAllReps) {
      return res.status(400).json({ error: 'not_applicable_to_team',
        detail: 'Health score, rank and daily to-dos are per rep. Pick a rep to see them.' });
    }
    const nm = OWNER_ID_TO_NAME[ownerId] || 'Unknown';
    const q = REP_ANNUAL_QUOTA[ownerId] || 0;
    return todayAiHandler({ hsToken, ownerId, ownerName: nm, annualQuota: q, res });
  }

  // ===== PIPELINE VIEW (HubSpot-style deal amount metrics + filters) =====
  // Params: scope=open|quarter (close date in current quarter) ·
  //         pipeline=ds|all · owner=me|all
  if (urlObj.searchParams.get('action') === 'pipeline_view') {
    try {
      const rawScope = urlObj.searchParams.get('scope');
      const scope = ['quarter', 'next_quarter'].includes(rawScope) ? rawScope : 'open';
      const pipelineSel = urlObj.searchParams.get('pipeline') === 'all' ? 'all' : 'ds';
      // "me" means the current selection, and when that selection IS the team,
      // an EQ on the sentinel would have matched nothing and shown an empty
      // pipeline instead of the team's.
      const ownerScope = urlObj.searchParams.get('owner') === 'all' ? 'all' : 'me';
      const pvOwnerFilter = isAllReps
        ? { propertyName: 'hubspot_owner_id', operator: 'IN', values: ALL_REP_IDS() }
        : { propertyName: 'hubspot_owner_id', operator: 'EQ', value: ownerId };
      const nowPv = new Date();
      // The window this view is about: current quarter, the next one, or (for
      // "open") the current one, which the header still labels.
      const offset = scope === 'next_quarter' ? 1 : 0;
      const { start: qS, end: qE, name: qNm } = quarterRangeOffset(offset, nowPv);

      const filters = [];
      if (pipelineSel === 'ds') filters.push({ propertyName: 'pipeline', operator: 'EQ', value: DS_PIPELINE });
      if (ownerScope === 'me') filters.push(pvOwnerFilter);
      if (scope === 'quarter' || scope === 'next_quarter') {
        filters.push({ propertyName: 'closedate', operator: 'BETWEEN', value: qS.toISOString(), highValue: qE.toISOString() });
      } else {
        filters.push({ propertyName: 'hs_is_closed', operator: 'NEQ', value: 'true' });
      }

      // Pipeline/stage labels for ALL pipelines (probabilities come from the
      // pipeline definition, so this also works outside the DS pipeline)
      const stageLabels = {}; const stageProbs = {}; const pipelineLabels = {};
      const [dealsRaw] = await Promise.all([
        fetchAll(hsToken, 'deals', filters,
          ['dealname', 'amount', 'dealstage', 'pipeline', 'closedate', 'createdate',
           'hubspot_owner_id', 'hs_is_closed', 'hs_is_closed_won',
           'notes_last_contacted', 'hs_lastmodifieddate'],
          [{ propertyName: 'amount', direction: 'DESCENDING' }], 6),
        (async () => {
          try {
            const pr = await fetch('https://api.hubapi.com/crm/v3/pipelines/deals', {
              headers: { Authorization: `Bearer ${hsToken}` }
            });
            if (!pr.ok) return;
            for (const pl of ((await pr.json()).results || [])) {
              pipelineLabels[pl.id] = pl.label;
              for (const st of (pl.stages || [])) {
                stageLabels[st.id] = st.label;
                const p = parseFloat(st.metadata?.probability);
                if (!Number.isNaN(p)) stageProbs[st.id] = p;
              }
            }
          } catch {}
        })()
      ]);

      const num = v => parseFloat(v) || 0;
      const list = dealsRaw.map(d => d.properties);
      const probOf = d => {
        const p = stageProbs[d.dealstage];
        if (p != null) return p;
        return STAGE_PROBABILITY[d.dealstage] ?? 0;
      };
      const isClosed = d => d.hs_is_closed === 'true';
      const isWon = d => d.hs_is_closed_won === 'true';
      const sum = arr => arr.reduce((s, d) => s + num(d.amount), 0);

      const openList = list.filter(d => !isClosed(d));
      const wonList = list.filter(isWon);
      const newList = list.filter(d => d.createdate && new Date(d.createdate) >= qS && new Date(d.createdate) <= qE);
      const total = sum(list), weighted = list.reduce((s, d) => s + num(d.amount) * probOf(d), 0);
      const openAmt = sum(openList), closedAmt = sum(wonList), newAmt = sum(newList);
      const ageDaysList = openList.filter(d => d.createdate).map(d => Math.max(0, (nowPv - new Date(d.createdate)) / 86400000));
      const avgAgeMonths = ageDaysList.length ? (ageDaysList.reduce((s, v) => s + v, 0) / ageDaysList.length) / 30.44 : 0;

      const metrics = {
        total:    { amount: total,     count: list.length,     avg: list.length ? total / list.length : 0 },
        weighted: { amount: weighted,  count: list.length,     avg: list.length ? weighted / list.length : 0 },
        open:     { amount: openAmt,   count: openList.length, avg: openList.length ? openAmt / openList.length : 0 },
        closed:   { amount: closedAmt, count: wonList.length,  avg: wonList.length ? closedAmt / wonList.length : 0 },
        new:      { amount: newAmt,    count: newList.length,  avg: newList.length ? newAmt / newList.length : 0 },
        avg_age_months: Math.round(avgAgeMonths * 10) / 10
      };

      const deals = list.slice(0, 100).map(d => ({
        id: d.hs_object_id || null,
        dealname: d.dealname || '(no name)',
        pipeline: pipelineLabels[d.pipeline] || d.pipeline,
        stage: stageLabels[d.dealstage] || STAGE_NAMES[d.dealstage] || d.dealstage,
        amount: num(d.amount),
        probability: probOf(d),
        weighted: num(d.amount) * probOf(d),
        owner: OWNER_ID_TO_NAME[d.hubspot_owner_id] || null,
        close_date: d.closedate || null,
        create_date: d.createdate || null,
        status: isWon(d) ? 'won' : (isClosed(d) ? 'lost' : 'open')
      }));

      // ===== Previous quarters =====
      // Four closed quarters, each a small search returning only what the
      // summary needs. Won rate here is by COUNT of decided deals (won + lost),
      // so open deals still sitting in an old quarter cannot flatter it.
      const HISTORY_QUARTERS = 4;
      const history = await Promise.all(
        Array.from({ length: HISTORY_QUARTERS }, (_, i) => i + 1).map(async back => {
          const { start, end, name } = quarterRangeOffset(-back, nowPv);
          const hFilters = [
            { propertyName: 'closedate', operator: 'BETWEEN', value: start.toISOString(), highValue: end.toISOString() }
          ];
          if (pipelineSel === 'ds') hFilters.push({ propertyName: 'pipeline', operator: 'EQ', value: DS_PIPELINE });
          if (ownerScope === 'me') hFilters.push(pvOwnerFilter);
          try {
            const raw = await fetchAll(hsToken, 'deals', hFilters,
              ['amount', 'dealstage', 'closedate', 'createdate', 'hs_is_closed', 'hs_is_closed_won'],
              [{ propertyName: 'amount', direction: 'DESCENDING' }], 3);
            const rows = raw.map(d => d.properties);
            const won  = rows.filter(isWon);
            const lost = rows.filter(d => isClosed(d) && !isWon(d));
            // Still open but carrying a close date inside a quarter that already
            // ended — i.e. deals that slipped. Worth seeing, not worth hiding.
            const openRows = rows.filter(d => !isClosed(d));

            const hTotal    = rows.reduce((s, d) => s + num(d.amount), 0);
            const hWeighted = rows.reduce((s, d) => s + num(d.amount) * probOf(d), 0);
            const hOpenAmt  = openRows.reduce((s, d) => s + num(d.amount), 0);
            const wonAmt    = won.reduce((s, d) => s + num(d.amount), 0);

            // "New" for a past quarter = deals CREATED inside it (same meaning as
            // the header card), regardless of when they closed.
            const newRows = rows.filter(d => d.createdate
              && new Date(d.createdate) >= start && new Date(d.createdate) <= end);
            const newAmt = newRows.reduce((s, d) => s + num(d.amount), 0);

            // For a finished quarter, "average deal age" of open deals is noise —
            // the clock never stopped. The useful equivalent is the sales cycle of
            // the deals that actually closed won: create date → close date.
            const cycles = won
              .filter(d => d.createdate && d.closedate)
              .map(d => (new Date(d.closedate) - new Date(d.createdate)) / 86400000)
              .filter(v => v >= 0);
            const avgCycleMonths = cycles.length
              ? (cycles.reduce((s, v) => s + v, 0) / cycles.length) / 30.44 : 0;

            const decided = won.length + lost.length;
            return {
              quarter: name,
              start: start.toISOString().slice(0, 10),
              deals: rows.length,
              won_count: won.length,
              lost_count: lost.length,
              open_count: openRows.length,
              won_amount: Math.round(wonAmt),
              avg_won: won.length ? Math.round(wonAmt / won.length) : 0,
              // Null (not 0%) when nothing was decided, and flagged when nobody
              // ever marks deals lost — a 100% rate then means "unrecorded", not "perfect".
              win_rate: decided ? Math.round((won.length / decided) * 100) : null,
              no_losses_recorded: decided > 0 && lost.length === 0,
              metrics: {
                total:    { amount: Math.round(hTotal),    count: rows.length,     avg: rows.length ? Math.round(hTotal / rows.length) : 0 },
                weighted: { amount: Math.round(hWeighted), count: rows.length,     avg: rows.length ? Math.round(hWeighted / rows.length) : 0 },
                open:     { amount: Math.round(hOpenAmt),  count: openRows.length, avg: openRows.length ? Math.round(hOpenAmt / openRows.length) : 0 },
                closed:   { amount: Math.round(wonAmt),    count: won.length,      avg: won.length ? Math.round(wonAmt / won.length) : 0 },
                new:      { amount: Math.round(newAmt),    count: newRows.length,  avg: newRows.length ? Math.round(newAmt / newRows.length) : 0 },
                avg_cycle_months: Math.round(avgCycleMonths * 10) / 10
              }
            };
          } catch {
            return { quarter: name, start: start.toISOString().slice(0, 10), error: true };
          }
        })
      );
      history.sort((a, b) => a.start.localeCompare(b.start)); // oldest → newest

      const okHist = history.filter(h => !h.error);
      const histTotals = {
        won_amount: okHist.reduce((s, h) => s + (h.won_amount || 0), 0),
        won_count: okHist.reduce((s, h) => s + (h.won_count || 0), 0),
        total_amount: okHist.reduce((s, h) => s + (h.metrics?.total.amount || 0), 0),
        new_amount: okHist.reduce((s, h) => s + (h.metrics?.new.amount || 0), 0),
        new_count: okHist.reduce((s, h) => s + (h.metrics?.new.count || 0), 0),
        lost_count: okHist.reduce((s, h) => s + (h.lost_count || 0), 0),
        // True when not a single deal was marked Closed Lost in four quarters.
        no_losses_recorded: okHist.length > 0 && okHist.every(h => h.lost_count === 0),
        quarters: okHist.length
      };
      histTotals.avg_per_quarter = histTotals.quarters
        ? Math.round(histTotals.won_amount / histTotals.quarters) : 0;

      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.status(200).json({
        params: { scope, pipeline: pipelineSel, owner: ownerScope, ownerId },
        quarter: qNm,
        quarter_start: qS.toISOString().slice(0, 10),
        quarter_end: qE.toISOString().slice(0, 10),
        metrics, deals, total_count: list.length,
        history, history_totals: histTotals
      });
    } catch (e) {
      return res.status(502).json({ error: 'pipeline_view failed', detail: e.message });
    }
  }

  // ===== LEAD JOURNEY =====
  // Every contact created in the window: where they came from (UTMs + source),
  // what happened after (first touch, contacted, lifecycle), and whether they
  // turned into a deal. ?filter=webinar narrows to webinar-sourced leads.
  if (urlObj.searchParams.get('action') === 'lead_journey') {
    try {
      const days = Math.min(365, parseInt(urlObj.searchParams.get('days') || '90', 10) || 90);
      const onlyWebinar = urlObj.searchParams.get('filter') === 'webinar';
      const since = new Date(Date.now() - days * 86400000).toISOString();

      const props = [
        'firstname', 'lastname', 'email', 'company', 'jobtitle', 'createdate',
        'hs_analytics_source', 'hs_analytics_source_data_1', 'hs_analytics_source_data_2',
        'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
        'first_conversion_event_name', 'first_conversion_date',
        'recent_conversion_event_name', 'recent_conversion_date', 'num_conversion_events',
        'notes_last_contacted', 'num_contacted_notes', 'hs_sales_email_last_replied',
        'lifecyclestage', 'hs_lead_status', 'hubspot_owner_id',
        'num_associated_deals', 'hs_latest_meeting_activity',
        // Custom offline-source properties. Webinars and events are tagged
        // here rather than through a web conversion, so without these two a
        // webinar lead that never filled a form looks like it came from nowhere.
        'source_event', 'source_name'
      ];

      // True totals for the window (cheap: limit 1, we only read `total`).
      // The row list below is capped, so never derive coverage from it.
      const countOnly = async filters => {
        try {
          const r = await hsSearch(hsToken, 'contacts', { filterGroups: [{ filters }], limit: 1, properties: [] });
          return r.total || 0;
        } catch { return null; }
      };
      const createdFilter = { propertyName: 'createdate', operator: 'GTE', value: since };
      const [totalCreated, totalPaid, totalWithUtmSource, totalWithUtmCampaign] = await Promise.all([
        countOnly([createdFilter]),
        countOnly([createdFilter, { propertyName: 'hs_analytics_source', operator: 'IN', values: ['PAID_SEARCH', 'PAID_SOCIAL'] }]),
        countOnly([createdFilter, { propertyName: 'utm_source', operator: 'HAS_PROPERTY' }]),
        countOnly([createdFilter, { propertyName: 'utm_campaign', operator: 'HAS_PROPERTY' }])
      ]);

      // Webinar view searches by CONVERSION event (not create date) — a webinar
      // lead is often an older contact who just registered. Two searches because
      // HubSpot ANDs filters inside one group.
      let contacts;
      if (onlyWebinar) {
        // Four searches, not two: a lead that came from a webinar we ran
        // offline has no web conversion at all — it is tagged only on
        // source_event / source_name. Searching conversions alone missed them.
        const search = (prop, op, value) => fetchAll(
          hsToken, 'contacts',
          [{ propertyName: prop, operator: op, value }],
          props, [{ propertyName: 'createdate', direction: 'DESCENDING' }], 3
        ).catch(() => []); // a portal without the custom prop must not 400 the tab
        const byKeyword = p => search(p, 'CONTAINS_TOKEN', 'webinar');

        // Keyword searches find webinars that say so. The allowlist searches
        // find the ones that don't — without these, a partner-named webinar is
        // never even fetched, so no amount of client-side filtering can save it.
        const named = [...WEBINAR_SOURCES].filter(v => !WEBINAR_RE.test(v));
        const found = await Promise.all([
          byKeyword('first_conversion_event_name'),
          byKeyword('recent_conversion_event_name'),
          byKeyword('source_event'),
          byKeyword('source_name'),
          ...named.flatMap(v => [search('source_event', 'EQ', v), search('source_name', 'EQ', v)])
        ]);
        const seen = new Set();
        contacts = found.flat().filter(c => !seen.has(c.id) && seen.add(c.id));
        // HubSpot's EQ on these string props is token/prefix-based, not exact,
        // so it over-fetches. isWebinar below is the real gate.
        contacts = contacts.filter(c => isWebinarProps(c.properties));
      } else {
        contacts = await fetchAll(hsToken, 'contacts', [
          { propertyName: 'createdate', operator: 'GTE', value: since }
        ], props, [{ propertyName: 'createdate', direction: 'DESCENDING' }], 5);
      }

      const isWebinar = isWebinarProps;

      // Where the lead actually came from, in priority order: an explicitly
      // tagged offline event beats an inferred web source, because someone
      // typed it in on purpose.
      const originOf = p =>
        p.source_event || p.source_name ||
        p.first_conversion_event_name || p.recent_conversion_event_name || null;

      let base = contacts.map(c => ({ id: c.id, p: c.properties }));
      if (onlyWebinar) base = base.filter(x => isWebinar(x.p));
      // Existing customers are not leads — drop them from the journey
      const customersDropped = base.filter(x => String(x.p.lifecyclestage || '').toLowerCase() === 'customer').length;
      base = base.filter(x => String(x.p.lifecyclestage || '').toLowerCase() !== 'customer');
      // Same scope rule as the Forms tab: DS sales team + unassigned only.
      // Partner Success owners (Chris, Sharon, Beto, Woody, David Cook) manage
      // existing accounts, so their contacts are noise in a demand-gen view.
      const nonDsDropped = base.filter(x => !isDsSalesOwned(x.p.hubspot_owner_id)).length;
      base = base.filter(x => isDsSalesOwned(x.p.hubspot_owner_id));
      const truncated = !onlyWebinar && contacts.length >= 500;

      // Deals for the contacts that have any (association + batch read)
      const withDeals = base.filter(x => parseInt(x.p.num_associated_deals || 0, 10) > 0).slice(0, 60);
      const dealsByContact = {};
      await Promise.all(withDeals.map(async x => {
        try {
          const ids = await hsAssociations(hsToken, 'contacts', x.id, 'deals');
          if (!ids.length) return;
          const deals = await hsBatchRead(hsToken, 'deals', ids,
            ['dealname', 'dealstage', 'pipeline', 'amount', 'createdate', 'closedate', 'hubspot_owner_id']);
          dealsByContact[x.id] = deals;
        } catch {}
      }));

      const SOURCE_LABELS = {
        ORGANIC_SEARCH: 'Organic Search', PAID_SEARCH: 'Paid Search', EMAIL_MARKETING: 'Email Marketing',
        SOCIAL_MEDIA: 'Organic Social', PAID_SOCIAL: 'Paid Social', REFERRALS: 'Referrals',
        OTHER_CAMPAIGNS: 'Other Campaigns', DIRECT_TRAFFIC: 'Direct Traffic', OFFLINE: 'Offline Sources',
        AI_REFERRALS: 'AI Referrals'
      };
      const dayDiff = (a, b) => (a && b) ? Math.round((Date.parse(b) - Date.parse(a)) / 86400000) : null;

      const rows = base.map(({ id, p }) => {
        const created = p.createdate || null;
        const firstConv = p.first_conversion_date || null;
        const lastTouch = p.notes_last_contacted || null;
        const deals = dealsByContact[id] || [];
        const won = deals.find(d => WON_STAGE_IDS.includes(d.dealstage));
        const best = won || deals[0] || null;
        // Journey stages actually reached, in order
        const stages = ['Created'];
        if (firstConv) stages.push('Converted');
        if (lastTouch) stages.push('Contacted');
        if (p.hs_latest_meeting_activity) stages.push('Meeting');
        if (best) stages.push('Deal');
        if (won) stages.push('Won');
        return {
          id,
          name: [p.firstname, p.lastname].filter(Boolean).join(' ') || p.email || '(no name)',
          email: p.email || null,
          company: p.company || null,
          jobtitle: p.jobtitle || null,
          created_at: created,
          source: SOURCE_LABELS[p.hs_analytics_source] || p.hs_analytics_source || null,
          source_detail: p.hs_analytics_source_data_1 || null,
          utm_source: p.utm_source || null,
          utm_medium: p.utm_medium || null,
          utm_campaign: p.utm_campaign || null,
          utm_content: p.utm_content || null,
          utm_term: p.utm_term || null,
          first_conversion: p.first_conversion_event_name || null,
          first_conversion_date: firstConv,
          last_conversion: p.recent_conversion_event_name || null,
          last_conversion_date: p.recent_conversion_date || null,
          conversions: parseInt(p.num_conversion_events || 0, 10) || 0,
          source_event: p.source_event || null,
          source_name: p.source_name || null,
          origin: originOf(p),
          is_webinar: isWebinar(p),
          webinar_reason: webinarReasonOf(p),
          webinar_source: webinarSourceOf(p),
          first_contact_at: lastTouch,
          days_to_first_contact: dayDiff(created, lastTouch),
          times_contacted: parseInt(p.num_contacted_notes || 0, 10) || 0,
          replied: !!p.hs_sales_email_last_replied,
          had_meeting: !!p.hs_latest_meeting_activity,
          lifecyclestage: p.lifecyclestage || null,
          lead_status: p.hs_lead_status || null,
          owner: OWNER_ID_TO_NAME[p.hubspot_owner_id] || null,
          stages,
          deal: best ? {
            name: best.dealname || '(no name)',
            stage: STAGE_NAMES[best.dealstage] || best.dealstage,
            amount: parseFloat(best.amount) || 0,
            created_at: best.createdate || null,
            won: !!won,
            days_to_deal: dayDiff(created, best.createdate),
            url: `https://app.hubspot.com/contacts/2675906/record/0-3/${best.id}`
          } : null,
          deal_count: deals.length,
          hubspot_url: `https://app.hubspot.com/contacts/2675906/record/0-1/${id}`
        };
      });

      // Funnel + attribution rollups
      const n = rows.length;
      const funnel = {
        created: n,
        converted: rows.filter(r2 => r2.first_conversion_date).length,
        contacted: rows.filter(r2 => r2.first_contact_at).length,
        meeting: rows.filter(r2 => r2.had_meeting).length,
        deal: rows.filter(r2 => r2.deal).length,
        won: rows.filter(r2 => r2.deal && r2.deal.won).length
      };
      const bySource = {};
      for (const r2 of rows) {
        // In the webinar view, group by the value that made it a webinar —
        // otherwise a dual-tagged lead lands under the conference or the tool
        // that also touched it, and the table reads as if Apollo ran a webinar.
        // Elsewhere: an explicit offline tag beats HubSpot's generic "Offline
        // Sources" label — "Webinar Simulive" is an answer, "Offline" is not.
        const key = (onlyWebinar && r2.webinar_source)
          || r2.source_event || r2.source_name || r2.utm_source || r2.source || 'Unknown';
        if (!bySource[key]) bySource[key] = { source: key, leads: 0, contacted: 0, deals: 0, won: 0, value: 0 };
        bySource[key].leads++;
        if (r2.first_contact_at) bySource[key].contacted++;
        if (r2.deal) { bySource[key].deals++; bySource[key].value += r2.deal.amount; }
        if (r2.deal && r2.deal.won) bySource[key].won++;
      }
      const byCampaign = {};
      for (const r2 of rows.filter(x => x.utm_campaign)) {
        const key = r2.utm_campaign;
        if (!byCampaign[key]) byCampaign[key] = { campaign: key, source: r2.utm_source || null, leads: 0, deals: 0, won: 0, value: 0 };
        byCampaign[key].leads++;
        if (r2.deal) { byCampaign[key].deals++; byCampaign[key].value += r2.deal.amount; }
        if (r2.deal && r2.deal.won) byCampaign[key].won++;
      }
      const ttc = rows.filter(r2 => r2.days_to_first_contact != null).map(r2 => r2.days_to_first_contact).sort((a, b) => a - b);

      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.status(200).json({
        days, filter: onlyWebinar ? 'webinar' : 'all',
        total: n, truncated, customers_excluded: customersDropped,
        hidden_non_ds: nonDsDropped,
        // Window-wide truths (independent of the row cap above)
        window_totals: onlyWebinar ? null : {
          created: totalCreated,
          paid: totalPaid,
          with_utm_source: totalWithUtmSource,
          with_utm_campaign: totalWithUtmCampaign
        },
        utm_tagged: rows.filter(r2 => r2.utm_source || r2.utm_campaign).length,
        webinar_leads: rows.filter(r2 => r2.is_webinar).length,
        funnel,
        median_days_to_contact: ttc.length ? ttc[Math.floor(ttc.length / 2)] : null,
        by_source: Object.values(bySource).sort((a, b) => b.leads - a.leads),
        by_campaign: Object.values(byCampaign).sort((a, b) => b.leads - a.leads).slice(0, 20),
        rows: rows.slice(0, 300),
        fetchedAt: new Date().toISOString()
      });
    } catch (e) {
      return res.status(500).json({ error: 'lead_journey failed', detail: e.message });
    }
  }

  // ===== FORM SUBMISSIONS TRACKER =====
  // Mirrors the "form submissions" Google Sheet: every contact with a recent
  // conversion (website form or meeting link), whether sales has contacted them
  // since, and how long it took. Sorted newest first.
  if (urlObj.searchParams.get('action') === 'form_submissions') {
    try {
      const days = Math.min(365, parseInt(urlObj.searchParams.get('days') || '90', 10) || 90);
      const since = new Date(Date.now() - days * 86400000).toISOString();
      const props = [
        'firstname', 'lastname', 'email', 'phone', 'company', 'jobtitle',
        'recent_conversion_event_name', 'recent_conversion_date',
        'first_conversion_event_name', 'first_conversion_date',
        'num_conversion_events', 'num_contacted_notes', 'notes_last_contacted',
        'hubspot_owner_id', 'hs_lead_status', 'lifecyclestage', 'hs_analytics_source'
      ];
      // Contacts + owners in PARALLEL (owners list is small and rarely changes)
      const ownerNames = { ...OWNER_ID_TO_NAME };
      const [contacts] = await Promise.all([
        fetchAll(hsToken, 'contacts', [
          { propertyName: 'recent_conversion_date', operator: 'GTE', value: since }
        ], props, [{ propertyName: 'recent_conversion_date', direction: 'DESCENDING' }], 3),
        (async () => {
          try {
            let after2 = null;
            for (let p2 = 0; p2 < 3; p2++) {
              const or = await fetch(`https://api.hubapi.com/crm/v3/owners/?limit=100${after2 ? `&after=${after2}` : ''}`, {
                headers: { Authorization: `Bearer ${hsToken}` }
              });
              if (!or.ok) break;
              const oj = await or.json();
              for (const o of (oj.results || [])) {
                ownerNames[o.id] = [o.firstName, o.lastName].filter(Boolean).join(' ') || o.email || o.id;
              }
              after2 = oj.paging?.next?.after || null;
              if (!after2) break;
            }
          } catch {}
        })()
      ]);

      const SOURCE_LABELS = {
        ORGANIC_SEARCH: 'Organic Search', PAID_SEARCH: 'Paid Search', EMAIL_MARKETING: 'Email Marketing',
        SOCIAL_MEDIA: 'Organic Social', PAID_SOCIAL: 'Paid Social', REFERRALS: 'Referrals',
        OTHER_CAMPAIGNS: 'Other Campaigns', DIRECT_TRAFFIC: 'Direct Traffic', OFFLINE: 'Offline Sources',
        AI_REFERRALS: 'AI Referrals'
      };

      const rows = contacts.map(c => {
        const p = c.properties;
        const submittedAt = p.recent_conversion_date || null;
        const lastContacted = p.notes_last_contacted || null;
        const subMs = submittedAt ? Date.parse(submittedAt) : null;
        const lcMs = lastContacted ? Date.parse(lastContacted) : null;
        const contacted = !!(subMs && lcMs && lcMs >= subMs);
        const daysToContact = contacted ? Math.round((lcMs - subMs) / 86400000) : null;
        const daysSinceSubmission = subMs ? Math.round((Date.now() - subMs) / 86400000) : null;
        const daysSinceLastContact = lcMs ? Math.round((Date.now() - lcMs) / 86400000) : null;
        const formName = p.recent_conversion_event_name || '';
        return {
          id: c.id,
          name: [p.firstname, p.lastname].filter(Boolean).join(' ') || p.email || '(no name)',
          email: p.email || null,
          phone: p.phone || null,
          company: p.company || null,
          jobtitle: p.jobtitle || null,
          submission_type: /^Meetings Link:/i.test(formName) ? 'Meeting link booking' : 'Website form',
          form_name: formName || null,
          submitted_at: submittedAt,
          contacted,
          last_contacted: lastContacted,
          days_to_contact: daysToContact,
          days_since_submission: daysSinceSubmission,
          days_since_last_contact: daysSinceLastContact,
          times_contacted: parseInt(p.num_contacted_notes || 0, 10) || 0,
          total_submissions: parseInt(p.num_conversion_events || 0, 10) || 0,
          first_conversion: p.first_conversion_event_name || null,
          first_conversion_date: p.first_conversion_date || null,
          owner_id: p.hubspot_owner_id || null,
          owner: ownerNames[p.hubspot_owner_id] || (p.hubspot_owner_id ? `Owner ${p.hubspot_owner_id}` : null),
          lead_status: p.hs_lead_status || null,
          lifecyclestage: p.lifecyclestage || null,
          source: SOURCE_LABELS[p.hs_analytics_source] || p.hs_analytics_source || null,
          hubspot_url: `https://app.hubspot.com/contacts/2675906/record/0-1/${c.id}`
        };
      });

      // DS Sales only: the 4 active sellers + unassigned submissions (nobody
      // picked those up yet, which is the whole point of this tab).
      // Everything owned by Partner Success / CS (Chris Hart, Sharon Peacock,
      // Woody Robertson, David Cook, Beto Cervantes, Cody) is filtered out.
      const DS_FORM_OWNERS = DS_SALES_OWNERS;
      const isCustomer = r2 => String(r2.lifecyclestage || '').toLowerCase() === 'customer';
      const filtered = rows.filter(r2 =>
        (!r2.owner_id || DS_FORM_OWNERS.has(String(r2.owner_id))) && !isCustomer(r2)
      );
      const hiddenCount = rows.filter(r2 => r2.owner_id && !DS_FORM_OWNERS.has(String(r2.owner_id))).length;
      const hiddenCustomers = rows.filter(isCustomer).length;

      const missed = filtered.filter(r2 => !r2.contacted).length;
      const respTimes = filtered.filter(r2 => r2.days_to_contact != null).map(r2 => r2.days_to_contact).sort((a, b) => a - b);
      const medianResponse = respTimes.length ? respTimes[Math.floor(respTimes.length / 2)] : null;
      // Submissions move slowly — cache in the browser so reloads are instant
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.status(200).json({
        days, total: filtered.length, not_contacted: missed, median_days_to_contact: medianResponse,
        hidden_non_ds: hiddenCount, hidden_customers: hiddenCustomers,
        rows: filtered, fetchedAt: new Date().toISOString()
      });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // Contact search (autocomplete for logging modals)
  if (urlObj.searchParams.get('action') === 'search_contact') {
    const q = (urlObj.searchParams.get('q') || '').trim();
    if (!q) return res.status(200).json({ results: [] });
    try {
      const body = {
        filterGroups: [
          { filters: [{ propertyName: 'email', operator: 'CONTAINS_TOKEN', value: q }] },
          { filters: [{ propertyName: 'firstname', operator: 'CONTAINS_TOKEN', value: q }] },
          { filters: [{ propertyName: 'lastname', operator: 'CONTAINS_TOKEN', value: q }] },
          { filters: [{ propertyName: 'company', operator: 'CONTAINS_TOKEN', value: q }] }
        ],
        properties: ['email', 'firstname', 'lastname', 'company', 'hubspot_owner_id'],
        limit: 10
      };
      const r = await hsSearch(hsToken, 'contacts', body);
      const results = (r.results || []).map(c => ({
        id: c.id,
        email: c.properties.email || null,
        name: [c.properties.firstname, c.properties.lastname].filter(Boolean).join(' ') || null,
        company: c.properties.company || null
      }));
      return res.status(200).json({ results });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // Logging actions — POST engagement to HubSpot on behalf of the current rep
  if (req.method === 'POST' && ['log_email', 'log_meeting', 'log_note'].includes(urlObj.searchParams.get('action'))) {
    const action = urlObj.searchParams.get('action');
    // An engagement is owned by one person. Writing it with the team sentinel
    // would create a HubSpot record owned by nobody.
    if (isAllReps) {
      return res.status(400).json({ error: 'pick_a_rep',
        detail: 'Logging an activity records it against one rep. Choose a rep in the selector first.' });
    }
    let payload;
    try { payload = typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}'); }
    catch { return res.status(400).json({ error: 'Invalid JSON body' }); }

    const contactId = payload.contactId || null;
    const nowMs = Date.now();

    // Build properties + associations per action type
    let objectType, properties;
    if (action === 'log_email') {
      const to = (payload.to || '').trim();
      const subject = (payload.subject || '').trim();
      const bodyText = (payload.body || '').trim();
      if (!to || !subject) return res.status(400).json({ error: 'to and subject required' });
      objectType = 'emails';
      properties = {
        hs_timestamp: String(payload.timestamp || nowMs),
        hs_email_direction: 'EMAIL',
        hs_email_status: 'SENT',
        hubspot_owner_id: ownerId,
        hs_email_subject: subject,
        hs_email_text: bodyText,
        hs_email_headers: JSON.stringify({ to: [{ email: to }], from: { email: user.email } })
      };
    } else if (action === 'log_meeting') {
      const title = (payload.title || '').trim();
      const startMs = parseInt(payload.startTime || nowMs, 10);
      const durationMin = parseInt(payload.durationMinutes || 30, 10);
      const notesBody = (payload.notes || '').trim();
      const outcome = (payload.outcome || 'COMPLETED').toUpperCase();
      if (!title) return res.status(400).json({ error: 'title required' });
      objectType = 'meetings';
      properties = {
        hs_timestamp: String(startMs),
        hs_meeting_title: title,
        hs_meeting_body: notesBody,
        hs_meeting_start_time: String(startMs),
        hs_meeting_end_time: String(startMs + durationMin * 60 * 1000),
        hs_meeting_outcome: outcome,
        hubspot_owner_id: ownerId
      };
    } else if (action === 'log_note') {
      const noteBody = (payload.body || '').trim();
      if (!noteBody) return res.status(400).json({ error: 'body required' });
      objectType = 'notes';
      properties = {
        hs_timestamp: String(payload.timestamp || nowMs),
        hs_note_body: noteBody,
        hubspot_owner_id: ownerId
      };
    }

    // Build associations — HubSpot v3 uses associations array with associationTypeId
    // (See https://developers.hubspot.com/docs/api/crm/associations)
    const CONTACT_ASSOC_TYPE = {
      emails: 198,      // email → contact
      meetings: 200,    // meeting → contact
      notes: 202        // note → contact
    };
    const body = { properties };
    if (contactId) {
      body.associations = [{
        to: { id: String(contactId) },
        types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: CONTACT_ASSOC_TYPE[objectType] }]
      }];
    }

    try {
      const r = await fetch(`https://api.hubapi.com/crm/v3/objects/${objectType}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${hsToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        return res.status(r.status).json({ error: j.message || `HubSpot ${r.status}`, detail: j });
      }
      return res.status(200).json({
        ok: true,
        id: j.id,
        type: objectType,
        hs_url: `https://app.hubspot.com/contacts/${j.portalId || ''}/${objectType}/${j.id}`,
        created_by: user.email
      });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  const ownerName = isAllReps ? 'All reps' : (OWNER_ID_TO_NAME[ownerId] || 'Unknown');
  // Team quota is the sum of the individual quotas, so attainment stays a
  // like-for-like percentage instead of one rep's target against team revenue.
  const annualQuota = isAllReps
    ? ALL_REP_IDS().reduce((n, id) => n + (REP_ANNUAL_QUOTA[id] || 0), 0)
    : (REP_ANNUAL_QUOTA[ownerId] || 0);

  const now = new Date();
  const todayStart = startOfDayUTC(now);
  const todayEnd = endOfDayUTC(now);
  const weekEnd = endOfWeekUTC(now);
  // The full load is ~40 HubSpot requests. If this instance built the same
  // owner's numbers in the last 3 minutes, reuse them. Only who is looking
  // differs, so that part is filled in per request. Refresh skips this.
  const mainHit = MAIN_CACHE.get(ownerId);
  if (mainHit && !urlObj.searchParams.get('fresh') && Date.now() - mainHit.t < 3 * 60000) {
    res.setHeader('Cache-Control', 'private, max-age=180');
    return res.status(200).json({ ...mainHit.payload,
      rep: { ...mainHit.payload.rep, email: user.email, role: user.role },
      available_reps: (user.role === 'admin' || user.role === 'manager')
        ? [{ ownerId: ALL_REPS, name: 'All reps (team)' },
           ...Object.entries(OWNER_ID_TO_NAME).map(([id, name]) => ({ ownerId: id, name }))]
        : null });
  }

  const { start: qStart, end: qEnd, name: qName } = quarterRange(now);
  const yStart = yearStart(now);

  // Rolling windows for activity counts
  const sevenDaysAgo  = new Date(now.getTime() - 7  * 86400000);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 86400000);

  // One filter, reused by all 22 queries below — so the team view is a single
  // EQ → IN swap rather than 22 separate edits that could drift apart.
  const ownerFilter = isAllReps
    ? { propertyName: 'hubspot_owner_id', operator: 'IN', values: ALL_REP_IDS() }
    : { propertyName: 'hubspot_owner_id', operator: 'EQ', value: ownerId };
  const pipelineFilter = { propertyName: 'pipeline', operator: 'EQ', value: DS_PIPELINE };

  // Helper: count of an engagement object in a date window
  const countEng = async (obj, dateProp, fromISO, toISO, extra = []) =>
    (await hsSearch(hsToken, obj, {
      filterGroups: [{ filters: [
        ownerFilter,
        { propertyName: dateProp, operator: 'BETWEEN', value: fromISO, highValue: toISO },
        ...extra
      ]}],
      limit: 1, properties: []
    })).total || 0;

  // ---- Parallel data fetches ----
  const [
    openDealsResp,
    wonYtdResp,
    wonQuarterResp,
    tasksDueTodayResp,
    meetingsThisWeekRaw,
    recentWonResp,
    recentLostResp,
    lostYtdResp,
    // Activity counts (rolling 7d)
    callsWeek,
    emailsWeek,
    _meetingsWeekUnused,
    tasksWeek,
    // Activity counts (rolling 30d)
    calls30d,
    emails30d,
    monthMeetingsRaw,
    tasks30d,
    // Recent activity feed (top 10 of each type)
    recentCallsResp,
    recentEmailsResp,
    _recentMeetingsUnused,
    recentTasksResp,
    // Full email engagement (30d) for metrics
    allEmailsResp
  ] = await Promise.all([
    // Open deals owned by rep, in DS pipeline, not closed
    fetchAll(hsToken, 'deals', [
      pipelineFilter,
      ownerFilter,
      { propertyName: 'dealstage', operator: 'NOT_IN', values: [...WON_STAGE_IDS, ...LOST_STAGE_IDS] }
    ], ['dealname', 'amount', 'dealstage', 'pipeline', 'hubspot_owner_id', 'notes_last_contacted', 'notes_last_updated', 'hs_lastmodifieddate', 'closedate', 'createdate'], [{ propertyName: 'hs_lastmodifieddate', direction: 'DESCENDING' }], 10),

    // Closed-won YTD (with createdate for cycle time)
    fetchAll(hsToken, 'deals', [
      pipelineFilter, ownerFilter,
      { propertyName: 'dealstage', operator: 'IN', values: WON_STAGE_IDS },
      { propertyName: 'closedate', operator: 'GTE', value: yStart.toISOString() }
    ], ['dealname', 'amount', 'closedate', 'createdate', 'hs_arr', 'hs_acv'], null, 10),

    // Closed-won this quarter
    fetchAll(hsToken, 'deals', [
      pipelineFilter, ownerFilter,
      { propertyName: 'dealstage', operator: 'IN', values: WON_STAGE_IDS },
      { propertyName: 'closedate', operator: 'BETWEEN', value: qStart.toISOString(), highValue: qEnd.toISOString() }
    ], ['dealname', 'amount', 'closedate'], null, 5),

    // Tasks due today (or overdue, not completed)
    fetchAll(hsToken, 'tasks', [
      ownerFilter,
      { propertyName: 'hs_task_status', operator: 'NEQ', value: 'COMPLETED' },
      { propertyName: 'hs_timestamp', operator: 'LTE', value: todayEnd.toISOString() }
    ], ['hs_task_subject', 'hs_task_priority', 'hs_task_status', 'hs_timestamp', 'hs_task_type'],
      [{ propertyName: 'hs_timestamp', direction: 'ASCENDING' }], 3),

    // Meetings this week (start..endOfWeek)
    fetchAll(hsToken, 'meetings', [
      ownerFilter,
      { propertyName: 'hs_meeting_start_time', operator: 'BETWEEN', value: startOfDayUTC(new Date(now.getTime() - 7 * 86400000)).toISOString(), highValue: weekEnd.toISOString() }
    ], ['hs_meeting_title', 'hs_meeting_start_time', 'hs_meeting_outcome'],
      [{ propertyName: 'hs_meeting_start_time', direction: 'DESCENDING' }], 3),

    // 5 most recent won
    fetchAll(hsToken, 'deals', [
      pipelineFilter, ownerFilter,
      { propertyName: 'dealstage', operator: 'IN', values: WON_STAGE_IDS }
    ], ['dealname', 'amount', 'closedate'],
      [{ propertyName: 'closedate', direction: 'DESCENDING' }], 1),

    // 5 most recent lost
    fetchAll(hsToken, 'deals', [
      pipelineFilter, ownerFilter,
      { propertyName: 'dealstage', operator: 'IN', values: LOST_STAGE_IDS }
    ], ['dealname', 'amount', 'closedate', 'closed_lost_reason'],
      [{ propertyName: 'closedate', direction: 'DESCENDING' }], 1),

    // All lost YTD (for win rate)
    fetchAll(hsToken, 'deals', [
      pipelineFilter, ownerFilter,
      { propertyName: 'dealstage', operator: 'IN', values: LOST_STAGE_IDS },
      { propertyName: 'closedate', operator: 'GTE', value: yStart.toISOString() }
    ], ['amount', 'closedate'], null, 10),

    // ---- Activity counts (last 7 days) ----
    countEng('calls',    'hs_timestamp',           sevenDaysAgo.toISOString(), now.toISOString()),
    countEng('emails',   'hs_timestamp',           sevenDaysAgo.toISOString(), now.toISOString(), SENT_ONLY),
    Promise.resolve(0),   // meetings this week: derived from the 30-day list below
    countEng('tasks',    'hs_timestamp',           sevenDaysAgo.toISOString(), now.toISOString()),

    // ---- Activity counts (last 30 days) ----
    countEng('calls',    'hs_timestamp',           thirtyDaysAgo.toISOString(), now.toISOString()),
    countEng('emails',   'hs_timestamp',           thirtyDaysAgo.toISOString(), now.toISOString(), SENT_ONLY),
    // Every meeting held in the last 30 days. Fetched, not just counted, so
    // personal calendar entries and internal chats can be taken out below.
    fetchAll(hsToken, 'meetings', [ownerFilter,
      { propertyName: 'hs_meeting_start_time', operator: 'BETWEEN', value: thirtyDaysAgo.toISOString(), highValue: now.toISOString() }],
      ['hs_meeting_title', 'hs_meeting_outcome', 'hs_meeting_start_time', 'hubspot_owner_id'],
      [{ propertyName: 'hs_meeting_start_time', direction: 'DESCENDING' }], 10),
    countEng('tasks',    'hs_timestamp',           thirtyDaysAgo.toISOString(), now.toISOString()),

    // ---- Recent activity feed (last 10 of each type) ----
    fetchAll(hsToken, 'calls',    [ownerFilter, { propertyName: 'hs_timestamp', operator: 'GTE', value: thirtyDaysAgo.toISOString() }],
      ['hs_call_title', 'hs_call_body', 'hs_call_direction', 'hs_call_duration', 'hs_timestamp', 'hubspot_owner_id'],
      [{ propertyName: 'hs_timestamp', direction: 'DESCENDING' }], 1),
    fetchAll(hsToken, 'emails',   [ownerFilter, { propertyName: 'hs_timestamp', operator: 'GTE', value: thirtyDaysAgo.toISOString() }],
      ['hs_email_subject', 'hs_email_direction', 'hs_email_status', 'hs_timestamp', 'hubspot_owner_id'],
      [{ propertyName: 'hs_timestamp', direction: 'DESCENDING' }], 1),
    Promise.resolve([]),   // meetings for the feed come from the 30-day list above
    fetchAll(hsToken, 'tasks',    [ownerFilter, { propertyName: 'hs_timestamp', operator: 'GTE', value: thirtyDaysAgo.toISOString() }],
      ['hs_task_subject', 'hs_task_status', 'hs_task_type', 'hs_timestamp', 'hubspot_owner_id'],
      [{ propertyName: 'hs_timestamp', direction: 'DESCENDING' }], 1),

    // ---- Full email engagement (30d) for open / click / reply / bounce metrics ----
    fetchAll(hsToken, 'emails', [
      ownerFilter,
      { propertyName: 'hs_timestamp', operator: 'GTE', value: thirtyDaysAgo.toISOString() }
    ], ['hs_email_subject', 'hs_email_status', 'hs_email_direction',
        'hs_email_open_count', 'hs_email_click_count', 'hs_email_bounce_error_detail_message',
        'hs_email_thread_id', 'hs_timestamp'],
      [{ propertyName: 'hs_timestamp', direction: 'DESCENDING' }], 10)
  ]);

  // Meetings: keep only the ones with a client (see lib/client-meetings.js).
  // If HubSpot refuses the lookup, every meeting is counted and the page says so.
  const clientIds = await clientMeetingIds(hsToken,
    [...monthMeetingsRaw, ...meetingsThisWeekRaw].map(x => x.id));
  const isClientMeeting = x => !clientIds || clientIds.has(String(x.id));
  const monthClientMeetings = monthMeetingsRaw.filter(isClientMeeting);
  const meetings30d = monthClientMeetings.length;
  const meetingsWeek = monthClientMeetings.filter(x =>
    new Date(x.properties.hs_meeting_start_time || 0) >= sevenDaysAgo).length;
  const recentMeetingsResp = monthClientMeetings.slice(0, 20);
  const meetingsThisWeekResp = meetingsThisWeekRaw.filter(isClientMeeting);

  // ---- Compute Today tab ----
  const openDeals = openDealsResp.map(d => d.properties);

  const openPipelineSum = openDeals.reduce((s, d) => s + (parseFloat(d.amount) || 0), 0);
  const weightedForecast = openDeals.reduce((s, d) => {
    const a = parseFloat(d.amount) || 0;
    const p = STAGE_PROBABILITY[d.dealstage] ?? 0;
    return s + a * p;
  }, 0);

  const tasksList = tasksDueTodayResp.map(t => {
    const p = t.properties;
    const due = p.hs_timestamp ? new Date(p.hs_timestamp) : null;
    const overdue = due && due < todayStart;
    return {
      id: t.id,
      subject: p.hs_task_subject || '(no subject)',
      due_iso: p.hs_timestamp || null,
      due_label: due ? (overdue ? 'overdue' : due.toISOString().slice(11, 16) + ' UTC') : 'no due',
      priority: p.hs_task_priority || null,
      type: p.hs_task_type || null
    };
  });

  const meetingsThisWeekCount = meetingsThisWeekResp.length;

  // Needs attention: stale (>14d no activity) + hot (Contract or prob>=0.85)
  const needsAttention = openDeals
    .map(d => {
      const lastTouch = d.notes_last_contacted || d.notes_last_updated || d.hs_lastmodifieddate;
      const lastTouchDate = lastTouch ? new Date(lastTouch) : null;
      const days = lastTouchDate ? daysBetween(lastTouchDate, now) : null;
      const prob = STAGE_PROBABILITY[d.dealstage] ?? 0;
      const stale = days !== null && days >= STALE_DAYS;
      const hot = prob >= HOT_PROB_THRESHOLD;
      return {
        id: d.hs_object_id || null,
        dealname: d.dealname || '(no name)',
        stage: STAGE_NAMES[d.dealstage] || d.dealstage,
        amount: parseFloat(d.amount) || 0,
        last_activity_iso: lastTouch || null,
        days_stale: days,
        probability: prob,
        flag: hot ? 'hot' : (stale ? 'stale' : null)
      };
    })
    .filter(d => d.flag)
    .sort((a, b) => {
      // Hot first, then most stale
      if (a.flag === 'hot' && b.flag !== 'hot') return -1;
      if (a.flag !== 'hot' && b.flag === 'hot') return 1;
      return (b.days_stale || 0) - (a.days_stale || 0);
    })
    .slice(0, 8);

  // Goal tracker
  const closedYtd = wonYtdResp.reduce((s, d) => s + (parseFloat(d.properties.amount) || 0), 0);
  const closedQuarter = wonQuarterResp.reduce((s, d) => s + (parseFloat(d.properties.amount) || 0), 0);
  const quarterQuota = annualQuota / 4;
  const daysLeftQuarter = Math.max(0, daysBetween(now, qEnd));

  // Recent won/lost
  const recentWon = recentWonResp.slice(0, 5).map(d => ({
    id: d.id || d.properties.hs_object_id || null,
    dealname: d.properties.dealname || '(no name)',
    amount: parseFloat(d.properties.amount) || 0,
    close_date: d.properties.closedate || null
  }));
  const recentLost = recentLostResp.slice(0, 5).map(d => ({
    id: d.id || d.properties.hs_object_id || null,
    dealname: d.properties.dealname || '(no name)',
    amount: parseFloat(d.properties.amount) || 0,
    close_date: d.properties.closedate || null,
    reason: d.properties.closed_lost_reason || null
  }));

  // Open deals table (for My pipeline tab)
  const openDealsTable = openDeals
    .map(d => {
      const created = d.createdate ? new Date(d.createdate) : null;
      const closeAt = d.closedate ? new Date(d.closedate) : null;
      const lastTouch = d.notes_last_contacted || d.notes_last_updated || d.hs_lastmodifieddate;
      const daysSinceTouch = lastTouch ? daysBetween(new Date(lastTouch), now) : null;
      let engagement;
      if (daysSinceTouch == null) engagement = 'unknown';
      else if (daysSinceTouch <= 14) engagement = 'active';
      else if (daysSinceTouch <= 30) engagement = 'cold';
      else engagement = 'stale';
      const baseProb = STAGE_PROBABILITY[d.dealstage] ?? 0;
      const engMult = engagement === 'active' ? 1.0
                     : engagement === 'cold'  ? 0.7
                     : engagement === 'stale' ? 0.4
                     : 0.5;
      return {
        id: d.hs_object_id || null,
        dealname: d.dealname || '(no name)',
        stage: STAGE_NAMES[d.dealstage] || d.dealstage,
        stage_id: d.dealstage,
        amount: parseFloat(d.amount) || 0,
        probability: baseProb,
        close_likelihood: baseProb * engMult,
        weighted: (parseFloat(d.amount) || 0) * baseProb,
        create_date: d.createdate || null,
        close_date: d.closedate || null,
        last_modified: d.hs_lastmodifieddate || null,
        last_activity: lastTouch || null,
        days_since_activity: daysSinceTouch,
        engagement: engagement,
        age_days:  created ? daysBetween(created, now) : null,
        days_to_close: closeAt ? daysBetween(now, closeAt) : null
      };
    })
    .sort((a, b) => b.amount - a.amount);

  // ---- Pipeline metrics (YTD) ----
  const wonYtdArr = wonYtdResp.map(d => d.properties);
  const lostYtdArr = lostYtdResp.map(d => d.properties);

  const wonCount = wonYtdArr.length;
  const lostCount = lostYtdArr.length;
  const totalClosed = wonCount + lostCount;
  const winRate = totalClosed > 0 ? wonCount / totalClosed : 0;

  const wonAmounts = wonYtdArr.map(d => parseFloat(d.amount) || 0).filter(v => v > 0);
  const avgDealSize = wonAmounts.length ? wonAmounts.reduce((s, v) => s + v, 0) / wonAmounts.length : 0;
  const sortedWon = wonAmounts.slice().sort((a, b) => a - b);
  const medianDealSize = sortedWon.length
    ? (sortedWon.length % 2 === 0
        ? (sortedWon[sortedWon.length / 2 - 1] + sortedWon[sortedWon.length / 2]) / 2
        : sortedWon[Math.floor(sortedWon.length / 2)])
    : 0;

  // ACV / FYCV: prefer hs_arr or hs_acv if populated, else fall back to amount
  const wonAcvs = wonYtdArr
    .map(d => parseFloat(d.hs_arr || d.hs_acv || d.amount) || 0)
    .filter(v => v > 0);
  const avgAcv = wonAcvs.length ? wonAcvs.reduce((s, v) => s + v, 0) / wonAcvs.length : 0;

  // Sales cycle: closedate - createdate for won deals
  const cycleDaysList = wonYtdArr.map(d => {
    if (!d.createdate || !d.closedate) return null;
    const created = new Date(d.createdate);
    const closed = new Date(d.closedate);
    return Math.max(0, Math.round((closed - created) / 86400000));
  }).filter(v => v != null);
  const avgCycleDays = cycleDaysList.length
    ? Math.round(cycleDaysList.reduce((s, v) => s + v, 0) / cycleDaysList.length)
    : 0;

  const pipelineMetrics = {
    win_rate: winRate,
    won_count: wonCount,
    lost_count: lostCount,
    avg_cycle_days: avgCycleDays,
    avg_deal_size: avgDealSize,
    median_deal_size: medianDealSize,
    avg_acv: avgAcv
  };

  // Funnel by stage (with engagement %)
  const funnelOrder = ['56188255', '56188256', '56188257', '1301242997', '85090957'];
  const funnel = funnelOrder.map(sid => {
    const deals = openDeals.filter(d => d.dealstage === sid);
    const activeDeals = deals.filter(d => {
      const lastTouch = d.notes_last_contacted || d.notes_last_updated || d.hs_lastmodifieddate;
      if (!lastTouch) return false;
      return daysBetween(new Date(lastTouch), now) <= 14;
    });
    const totalAmount = deals.reduce((s, d) => s + (parseFloat(d.amount) || 0), 0);
    const baseProb = STAGE_PROBABILITY[sid] ?? 0;
    const engagedPct = deals.length > 0 ? activeDeals.length / deals.length : 0;
    // Engagement-adjusted close probability: base × (0.4..1.0) by engagement
    const engagementMultiplier = 0.4 + 0.6 * engagedPct;
    return {
      stage: STAGE_NAMES[sid],
      stage_id: sid,
      count: deals.length,
      amount: totalAmount,
      active_count: activeDeals.length,
      engaged_pct: engagedPct,
      base_probability: baseProb,
      close_likelihood: baseProb * engagementMultiplier
    };
  });

  // ---- Recent activity feed (merge + sort top 20) ----
  const feed = [];
  for (const c of recentCallsResp) {
    feed.push({
      type: 'call',
      rep: OWNER_ID_TO_NAME[c.properties.hubspot_owner_id] || null,
      subject: c.properties.hs_call_title || '(no title)',
      direction: c.properties.hs_call_direction || null,
      duration_sec: c.properties.hs_call_duration ? Math.round(+c.properties.hs_call_duration / 1000) : null,
      when: c.properties.hs_timestamp || null
    });
  }
  for (const e of recentEmailsResp) {
    feed.push({
      type: 'email',
      rep: OWNER_ID_TO_NAME[e.properties.hubspot_owner_id] || null,
      subject: e.properties.hs_email_subject || '(no subject)',
      direction: e.properties.hs_email_direction || null,
      status: e.properties.hs_email_status || null,
      when: e.properties.hs_timestamp || null
    });
  }
  for (const m2 of recentMeetingsResp) {
    feed.push({
      type: 'meeting',
      rep: OWNER_ID_TO_NAME[m2.properties.hubspot_owner_id] || null,
      subject: m2.properties.hs_meeting_title || '(no title)',
      outcome: m2.properties.hs_meeting_outcome || null,
      when: m2.properties.hs_meeting_start_time || null
    });
  }
  for (const t of recentTasksResp) {
    feed.push({
      type: 'task',
      rep: OWNER_ID_TO_NAME[t.properties.hubspot_owner_id] || null,
      subject: t.properties.hs_task_subject || '(no subject)',
      status: t.properties.hs_task_status || null,
      task_type: t.properties.hs_task_type || null,
      when: t.properties.hs_timestamp || null
    });
  }
  feed.sort((a, b) => new Date(b.when || 0) - new Date(a.when || 0));
  const recentActivityFeed = feed.slice(0, 20);

  // ---- Email performance (30d) ----
  // Counts: total outgoing (sent), opened (open_count>0 OR status OPEN/REPLIED), replied (status REPLIED OR thread has incoming reply), bounced (status BOUNCED)
  const emailObjs = (allEmailsResp || []).map(e => e.properties || {});
  const outgoing = emailObjs.filter(e => {
    const dir = (e.hs_email_direction || '').toUpperCase();
    return dir === 'EMAIL' || dir === 'OUTGOING' || dir === 'OUTGOING_EMAIL' || dir === '';
  });
  const incoming = emailObjs.filter(e => {
    const dir = (e.hs_email_direction || '').toUpperCase();
    return dir === 'INCOMING_EMAIL' || dir === 'INCOMING';
  });
  const sentCount = outgoing.length;
  const openedCount = outgoing.filter(e => {
    const status = (e.hs_email_status || '').toUpperCase();
    const opens = parseInt(e.hs_email_open_count || '0', 10) || 0;
    return opens > 0 || status === 'OPEN' || status === 'OPENED' || status === 'REPLIED';
  }).length;
  const clickedCount = outgoing.filter(e => (parseInt(e.hs_email_click_count || '0', 10) || 0) > 0).length;
  const repliedThreadIds = new Set(incoming.map(e => e.hs_email_thread_id).filter(Boolean));
  const repliedCount = outgoing.filter(e => {
    const status = (e.hs_email_status || '').toUpperCase();
    return status === 'REPLIED' || (e.hs_email_thread_id && repliedThreadIds.has(e.hs_email_thread_id));
  }).length;
  const bouncedCount = outgoing.filter(e => {
    const status = (e.hs_email_status || '').toUpperCase();
    return status === 'BOUNCED' || status === 'DROPPED' || !!e.hs_email_bounce_error_detail_message;
  }).length;
  const rate = (n) => sentCount > 0 ? n / sentCount : 0;

  const emailPerformance = {
    sent: sentCount,
    opened: openedCount,
    clicked: clickedCount,
    replied: repliedCount,
    bounced: bouncedCount,
    open_rate: rate(openedCount),
    click_rate: rate(clickedCount),
    reply_rate: rate(repliedCount),
    bounce_rate: rate(bouncedCount)
  };

  // Browser cache only (private): repeat loads / rep switching stay instant for
  // 3 min. This must not be s-maxage — the edge cache keys on the URL, not the
  // auth cookie, and a sales rep's response is chosen by their cookie, so a
  // shared cache would serve one rep's numbers to the next rep on the same URL.
  // The refresh button busts this with a &fresh= param.
  if (!urlObj.searchParams.get('fresh')) {
    res.setHeader('Cache-Control', 'private, max-age=180');
  } else {
    res.setHeader('Cache-Control', 'no-store');
  }
  const payload = {
    rep: { ownerId, name: ownerName, email: user.email, role: user.role, annualQuota,
           isAllReps, repCount: isAllReps ? ALL_REP_IDS().length : 1 },
    asOf: now.toISOString(),
    quarter: { name: qName, start: qStart.toISOString(), end: qEnd.toISOString(), days_left: daysLeftQuarter, quota: quarterQuota, closed: closedQuarter },
    today: {
      tasks_due_today: tasksList.length,
      meetings_this_week: meetingsThisWeekCount,
      open_pipeline: openPipelineSum,
      weighted_forecast: weightedForecast
    },
    tasks_for_today: tasksList.slice(0, 10),
    needs_attention: needsAttention,
    goal: {
      closed_ytd: closedYtd,
      annual_quota: annualQuota,
      percent_to_quota: annualQuota > 0 ? closedYtd / annualQuota : 0,
      gap: Math.max(0, annualQuota - closedYtd)
    },
    activity: {
      week:  { calls: callsWeek,  emails: emailsWeek,  meetings: meetingsWeek,  tasks: tasksWeek  },
      month: { calls: calls30d,   emails: emails30d,   meetings: meetings30d,   tasks: tasks30d   },
      email_performance: emailPerformance,
      meetings_verified: clientIds instanceof Set,
      recent_feed: recentActivityFeed
    },
    pipeline: { funnel, open_deals: openDealsTable, metrics: pipelineMetrics,
      trends: buildPipelineTrends({ wonYtdArr, lostYtdArr, annualQuota, now }) },
    recent: { won: recentWon, lost: recentLost },
    // Available reps for admin/manager dropdown
    available_reps: (user.role === 'admin' || user.role === 'manager')
      ? [{ ownerId: ALL_REPS, name: 'All reps (team)' },
         ...Object.entries(OWNER_ID_TO_NAME).map(([id, name]) => ({ ownerId: id, name }))]
      : null
  };
  MAIN_CACHE.set(ownerId, { t: Date.now(), payload });
  return res.status(200).json(payload);
}
