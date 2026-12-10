// /api/call-performance — sales call scoring data for the Call Performance dashboard
// GET ?days=90|30|180|365|all  &type=sales|all
//
// Source: HubSpot meeting records carrying the call_* properties written by the
// n8n "Sales Call Scoring" workflow (BANT, next step, intake basics). Nothing is
// computed here beyond aggregation — the scoring itself lives in HubSpot.
//
// Access: any logged-in user. Everyone can see the whole team; the widget
// decides whether to focus on one rep (the viewer, or the selected rep).

import { verifyAuthCookie, EMAIL_TO_OWNER_ID, OWNER_ID_TO_NAME } from '../lib/auth.js';
import { hsGate, MAX_RETRIES, retryDelay } from '../lib/hs-limit.js';
import { meetingUrls, callUrls } from '../lib/meeting-links.js';
import { bantByDeal } from '../lib/bant-deals.js';

export const config = { maxDuration: 60 };

// Cody (80532547) is deliberately out of the call-scoring view. He is not
// carrying a calling quota, and a single scored call was moving the team
// average that every rep is measured against: with him in, one call weighed the
// same as Charles's thirty.
//
// This exclusion lives here rather than in the widget on purpose. `team` below
// is summarise(calls) over this same list, so dropping him here also recomputes
// the team average, the rank and the grey comparison shape on the radar. Hiding
// him in the UI instead would have shown four reps compared against a five-rep
// average.
const REPS = ['118972528', '84179396', '90988586', '30458491']; // Jay, Michael, Charles, Drew

// Three views, because "calls scored" was mixing two different things.
//
// Measured over 90 days: 143 scored records, of which 64 were check_ins or
// "other" — webinars, a podcast interview, an implementation kickoff, internal
// chats. Their average is 17.3 against 35.7 for real selling conversations, and
// every single zero score in the period came from that group. Blending them
// pulled the team score down ~8 points and made it unreadable as a coaching
// number.
//
// So: SALES is the selling conversation, MEETINGS is everything else that was
// still a scheduled conversation, ALL is the blend that used to be the only
// option. Anything with no call_type falls into MEETINGS rather than silently
// counting as a sales call.
const SALES_TYPES = new Set(['discovery', 'demo', 'follow_up']);
const VIEW_TYPES = new Set(['sales', 'meetings', 'all']);
const isSalesType = c => SALES_TYPES.has(c.call_type || '');

const PROPS = [
  'hs_meeting_title', 'hs_meeting_start_time', 'hs_meeting_source', 'hubspot_owner_id',
  'call_scored_at', 'call_score_overall', 'call_bant_score',
  'call_bant_budget', 'call_bant_authority', 'call_bant_need', 'call_bant_timing',
  'call_next_step_score', 'call_next_step_outcome',
  'call_intake_score', 'call_intake_covered', 'call_type',
  'call_coaching_notes', 'call_transcript_url', 'call_zoom_meeting_id', 'call_rep_owner_id'
];

const INTAKE_ITEMS = [
  { id: 'populations', label: 'Day-one populations' },
  { id: 'sis', label: 'SIS and audit engine' },
  { id: 'crm', label: 'CRM' },
  { id: 'writeback', label: 'Write-back needs' },
  { id: 'golive_gate', label: 'Go-live gate' },
  { id: 'live_date', label: 'Live definition and date' },
  { id: 'signer', label: 'Signer and decision process' },
  { id: 'incumbent', label: 'Incumbent and competitors' }
];

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function hsSearch(token, body, attempt = 0) {
  await hsGate();
  const r = await fetch('https://api.hubapi.com/crm/v3/objects/meetings/search', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (r.status === 429 && attempt < MAX_RETRIES) {
    await sleep(retryDelay(attempt));
    return hsSearch(token, body, attempt + 1);
  }
  if (!r.ok) throw new Error(`HubSpot meetings ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// How many meetings the team actually held in the window, scored or not. One
// call, counted from the search `total` rather than fetching the records.
async function countTeamMeetings(token, sinceMs) {
  const filters = [{ propertyName: 'hubspot_owner_id', operator: 'IN', values: REPS }];
  if (sinceMs) filters.push({ propertyName: 'hs_meeting_start_time', operator: 'GTE', value: String(sinceMs) });
  try {
    const r = await hsSearch(token, { filterGroups: [{ filters }], properties: ['hs_meeting_title'], limit: 1 });
    return r.total || 0;
  } catch { return null; }   // a missing denominator must not break the page
}

// Phone calls logged in HubSpot (the call object, not a scheduled meeting).
// They are not recorded or scored, so the phone view is counts, talk time and
// the list of calls, per rep. Cody is included here: this is a count of work
// done, not an average he could skew.
const PHONE_REPS = Object.keys(OWNER_ID_TO_NAME);
// HubSpot's built-in call outcomes are stored as ids.
const CALL_OUTCOMES = {
  'f240bbac-87c9-4f6e-bf70-924b57d47db7': 'Connected',
  '9d9162e7-6cf3-4944-bf63-4dff82258764': 'Busy',
  'a4c4c377-d246-4b32-a13b-75a56a4cd0ff': 'Left live message',
  'b2cf5968-551e-4856-9783-52b3da59a7d0': 'Left voicemail',
  '73a0d17f-1163-4015-bdd5-ec830791da20': 'No answer',
  '17b47fee-58de-441e-a44c-c6300d46f273': 'Wrong number'
};
async function fetchPhoneCalls(token, sinceMs) {
  try {
    const filters = [{ propertyName: 'hubspot_owner_id', operator: 'IN', values: PHONE_REPS }];
    if (sinceMs) filters.push({ propertyName: 'hs_timestamp', operator: 'GTE', value: String(sinceMs) });
    const all = [];
    let after;
    for (let page = 0; page < 20; page++) {
      const body = { filterGroups: [{ filters }], limit: 100,
        properties: ['hs_call_title', 'hs_call_direction', 'hs_call_duration', 'hs_call_disposition', 'hs_timestamp', 'hubspot_owner_id'],
        sorts: [{ propertyName: 'hs_timestamp', direction: 'DESCENDING' }] };
      if (after) body.after = after;
      await hsGate();
      const r = await fetch('https://api.hubapi.com/crm/v3/objects/calls/search', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (!r.ok) throw new Error('calls ' + r.status);
      const j = await r.json();
      for (const it of (j.results || [])) all.push({ id: it.id, ...it.properties });
      if (!j.paging?.next?.after) break;
      after = j.paging.next.after;
    }
    const out = summarizePhoneCalls(all);
    const links = await callUrls(token, out.recent.map(c => c.id));
    for (const c of out.recent) c.hubspot_url = links[c.id] || null;
    return out;
  } catch (e) {
    console.error('[call-performance] phone calls:', e.message);
    return null;   // the meeting view must still load
  }
}

export function summarizePhoneCalls(all) {
  const minutes = c => (Number(c.hs_call_duration) || 0) / 60000;
  const outcome = c => CALL_OUTCOMES[c.hs_call_disposition] || '';
  const sum = list => ({
    calls: list.length,
    connected: list.filter(c => outcome(c) === 'Connected').length,
    minutes: Math.round(list.reduce((s, c) => s + minutes(c), 0))
  });
  const reps = PHONE_REPS
    .map(id => ({ id, name: OWNER_ID_TO_NAME[id] || id, ...sum(all.filter(c => String(c.hubspot_owner_id) === id)) }))
    .sort((x, y) => y.calls - x.calls);
  const recent = all.slice(0, 100).map(c => ({
    id: c.id,
    title: c.hs_call_title || 'Phone call',
    date: c.hs_timestamp,
    rep_id: String(c.hubspot_owner_id || ''),
    rep: OWNER_ID_TO_NAME[c.hubspot_owner_id] || '',
    direction: c.hs_call_direction === 'INBOUND' ? 'Inbound' : c.hs_call_direction === 'OUTBOUND' ? 'Outbound' : '',
    minutes: Math.round(minutes(c) * 10) / 10,
    outcome: outcome(c),
    hubspot_url: null   // filled in by fetchPhoneCalls: a call has no page of its own
  }));
  return { team: sum(all), reps, recent };
}

async function fetchScoredMeetings(token, sinceMs) {
  const filters = [{ propertyName: 'call_scored_at', operator: 'HAS_PROPERTY' }];
  if (sinceMs) filters.push({ propertyName: 'hs_meeting_start_time', operator: 'GTE', value: String(sinceMs) });
  const out = [];
  let after;
  for (let p = 0; p < 20; p++) {
    const body = { filterGroups: [{ filters }], properties: PROPS, limit: 100, sorts: [{ propertyName: 'hs_meeting_start_time', direction: 'DESCENDING' }] };
    if (after) body.after = after;
    const r = await hsSearch(token, body);
    for (const it of (r.results || [])) out.push({ id: it.id, ...it.properties });
    if (!r.paging?.next?.after) break;
    after = r.paging.next.after;
  }
  return out;
}

const num = v => (v === null || v === undefined || v === '') ? null : Number(v);
const tri = v => v === 'asked' ? 100 : (v === 'partially' ? 50 : 0);
const avg = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
const round1 = v => v === null ? null : Math.round(v * 10) / 10;

// Monday 00:00 UTC of the week containing d
function weekStart(iso) {
  const d = new Date(iso);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day);
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString().slice(0, 10);
}

function axesOf(calls) {
  return {
    budget: round1(avg(calls.map(c => tri(c.call_bant_budget)))),
    authority: round1(avg(calls.map(c => tri(c.call_bant_authority)))),
    need: round1(avg(calls.map(c => tri(c.call_bant_need)))),
    timing: round1(avg(calls.map(c => tri(c.call_bant_timing)))),
    next_step: round1(avg(calls.map(c => num(c.call_next_step_score)).filter(v => v !== null))),
    intake: round1(avg(calls.map(c => num(c.call_intake_score)).filter(v => v !== null)))
  };
}

function summarize(calls) {
  const overall = calls.map(c => num(c.call_score_overall)).filter(v => v !== null);
  const outcomes = {};
  for (const c of calls) { const o = c.call_next_step_outcome || 'none'; outcomes[o] = (outcomes[o] || 0) + 1; }
  const intakeCoverage = {};
  for (const it of INTAKE_ITEMS) intakeCoverage[it.id] = 0;
  for (const c of calls) for (const k of String(c.call_intake_covered || '').split(';').filter(Boolean)) if (k in intakeCoverage) intakeCoverage[k]++;
  return {
    calls: calls.length,
    overall: round1(avg(overall)),
    bant: round1(avg(calls.map(c => num(c.call_bant_score)).filter(v => v !== null))),
    next_step: round1(avg(calls.map(c => num(c.call_next_step_score)).filter(v => v !== null))),
    intake: round1(avg(calls.map(c => num(c.call_intake_score)).filter(v => v !== null))),
    booked_on_call_rate: calls.length ? round1((outcomes.booked_on_call || 0) / calls.length * 100) : null,
    outcomes,
    intake_coverage: Object.fromEntries(INTAKE_ITEMS.map(it => [it.id, calls.length ? round1(intakeCoverage[it.id] / calls.length * 100) : null])),
    axes: axesOf(calls)
  };
}

const NEXT_STEP_OUTCOMES = ['booked_on_call', 'attempted_on_call', 'asked_only', 'deferred_to_email', 'none'];

export default async function handler(req, res) {
  try {
    const token = process.env.DASHBOARD_TOKEN;
    const hsToken = process.env.HUBSPOT_TOKEN;
    if (!token || !hsToken) return res.status(500).json({ error: 'DASHBOARD_TOKEN or HUBSPOT_TOKEN not set' });
    const cookies = req.headers.cookie || '';
    const m = cookies.match(/(?:^|;\s*)auth=([^;]+)/);
    const user = m ? await verifyAuthCookie(m[1], token) : null;
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    const url = new URL(req.url, `http://${req.headers.host || 'x'}`);

    // A person corrects the next step the scorer chose (for example a meeting
    // that was in fact booked on the call). Saved on the meeting in HubSpot, so
    // every report that reads the property sees the correction.
    if (req.method === 'POST' && url.searchParams.get('action') === 'set_outcome') {
      if (user.role !== 'admin' && user.role !== 'manager') return res.status(403).json({ error: 'Only an admin or manager can change the next step.' });
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const id = String(body.meeting_id || '');
      const outcome = String(body.outcome || '');
      if (!/^\d+$/.test(id) || !NEXT_STEP_OUTCOMES.includes(outcome)) return res.status(400).json({ error: 'meeting_id and a valid outcome are required' });
      await hsGate();
      const r = await fetch(`https://api.hubapi.com/crm/v3/objects/meetings/${id}`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${hsToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ properties: { call_next_step_outcome: outcome } })
      });
      if (!r.ok) {
        const detail = (await r.text()).slice(0, 300);
        console.error('[call-performance] set_outcome', r.status, detail);
        return res.status(502).json({ error: 'hubspot_update_failed', status: r.status, detail });
      }
      console.log(`[call-performance] ${user.email} set next step of meeting ${id} to ${outcome}`);
      return res.status(200).json({ ok: true, meeting_id: id, outcome });
    }
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    // BANT per deal, over the deal's whole life (see lib/bant-deals.js). It reads
    // every scored call ever, not the page's date window, so it is its own request.
    if (url.searchParams.get('action') === 'bant') {
      try {
        const scored = (await fetchScoredMeetings(hsToken, null))
          .map(c => ({ ...c, rep_id: String(c.call_rep_owner_id || c.hubspot_owner_id || '') }))
          .filter(c => REPS.includes(c.rep_id));
        const out = await bantByDeal(hsToken, scored, REPS);
        res.setHeader('Cache-Control', 'private, max-age=300');
        return res.status(200).json({ generated_at: new Date().toISOString(), rep_names: OWNER_ID_TO_NAME, ...out });
      } catch (e) {
        console.error('[call-performance] bant', e.message);
        return res.status(502).json({ error: 'hubspot_failed', detail: e.message });
      }
    }

    const daysParam = url.searchParams.get('days') || '90';
    const days = daysParam === 'all' ? null : Math.max(7, Math.min(730, parseInt(daysParam, 10) || 90));
    const typeParam = url.searchParams.get('type');
    const type = VIEW_TYPES.has(typeParam) ? typeParam : 'sales';
    const sinceMs = days ? Date.now() - days * 86400000 : null;

    let all, meetingsHeld = null;
    try { all = await fetchScoredMeetings(hsToken, sinceMs); }
    catch (e) { return res.status(502).json({ error: 'hubspot_failed', detail: e.message }); }
    meetingsHeld = await countTeamMeetings(hsToken, sinceMs);
    const phoneCalls = await fetchPhoneCalls(hsToken, sinceMs);

    // Attribute each call to the rep who led it (call_rep_owner_id, falling back
    // to the meeting owner) and keep only the DS sales team.
    const teamRecords = all
      .map(c => ({ ...c, rep_id: String(c.call_rep_owner_id || c.hubspot_owner_id || '') }))
      .filter(c => REPS.includes(c.rep_id));

    const calls = teamRecords.filter(c =>
      type === 'all' ? true : type === 'meetings' ? !isSalesType(c) : isSalesType(c));

    // Counts for all three views, computed before filtering, so the buttons can
    // show what each one holds instead of making the viewer click to find out.
    const viewCounts = {
      sales: teamRecords.filter(isSalesType).length,
      meetings: teamRecords.filter(c => !isSalesType(c)).length,
      all: teamRecords.length
    };

    const byRep = {};
    for (const id of REPS) byRep[id] = [];
    for (const c of calls) byRep[c.rep_id].push(c);

    const reps = REPS.map(id => ({ id, name: OWNER_ID_TO_NAME[id] || id, ...summarize(byRep[id]) }))
      .filter(r => r.calls > 0)
      .sort((a, b) => (b.overall ?? -1) - (a.overall ?? -1));

    // Weekly trend: average overall per rep per week, plus the team average
    const weeks = Array.from(new Set(calls.map(c => weekStart(c.hs_meeting_start_time)))).sort();
    const trend = weeks.map(w => {
      const inWeek = calls.filter(c => weekStart(c.hs_meeting_start_time) === w);
      const row = { week: w, team: round1(avg(inWeek.map(c => num(c.call_score_overall)).filter(v => v !== null))), team_calls: inWeek.length, reps: {} };
      for (const id of REPS) {
        const rc = inWeek.filter(c => c.rep_id === id);
        if (!rc.length) continue;
        row.reps[id] = {
          calls: rc.length,
          overall: round1(avg(rc.map(c => num(c.call_score_overall)).filter(v => v !== null))),
          bant: round1(avg(rc.map(c => num(c.call_bant_score)).filter(v => v !== null))),
          next_step: round1(avg(rc.map(c => num(c.call_next_step_score)).filter(v => v !== null))),
          intake: round1(avg(rc.map(c => num(c.call_intake_score)).filter(v => v !== null))),
          // how many of the rep's calls that week ended in each next step
          outcomes: rc.reduce((o, c) => { const k = c.call_next_step_outcome || 'none'; o[k] = (o[k] || 0) + 1; return o; }, {})
        };
      }
      return row;
    });

    const recent = calls
      .slice()
      .sort((a, b) => new Date(b.hs_meeting_start_time) - new Date(a.hs_meeting_start_time))
      .slice(0, 60)
      .map(c => ({
        id: c.id,
        title: c.hs_meeting_title || 'Untitled call',
        date: c.hs_meeting_start_time,
        rep_id: c.rep_id,
        rep: OWNER_ID_TO_NAME[c.rep_id] || c.rep_id,
        call_type: c.call_type || 'other',
        overall: num(c.call_score_overall),
        bant: num(c.call_bant_score),
        next_step: num(c.call_next_step_score),
        intake: num(c.call_intake_score),
        bant_items: { budget: c.call_bant_budget, authority: c.call_bant_authority, need: c.call_bant_need, timing: c.call_bant_timing },
        outcome: c.call_next_step_outcome || 'none',
        intake_covered: String(c.call_intake_covered || '').split(';').filter(Boolean),
        coaching_notes: c.call_coaching_notes || '',
        transcript_url: c.call_transcript_url || null,
        hubspot_url: null
      }));
    // A meeting has no page of its own in HubSpot; link to the deal, company or
    // contact it is logged on.
    const links = await meetingUrls(hsToken, recent.map(c => c.id));
    for (const c of recent) c.hubspot_url = links[c.id] || null;

    res.setHeader('Cache-Control', 'private, max-age=120');
    return res.status(200).json({
      generated_at: new Date().toISOString(),
      filters: { days: days || 'all', type },
      intake_items: INTAKE_ITEMS,
      rep_names: OWNER_ID_TO_NAME,
      my_owner_id: EMAIL_TO_OWNER_ID[user.email] || null,
      role: user.role,
      team: summarize(calls),
      reps,
      trend,
      recent,
      view_counts: viewCounts,
      phone: phoneCalls,
      totals: { scored_in_hubspot: all.length, shown: calls.length,
                team_scored: teamRecords.length, meetings_held: meetingsHeld }
    });
  } catch (e) {
    console.error('[/api/call-performance]', e);
    if (!res.headersSent) return res.status(500).json({ error: 'internal_error', detail: e.message || String(e) });
  }
}
