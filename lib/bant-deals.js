// BANT measured on the deal instead of on each call.
//
// A first discovery call was being marked down for not having budget or timing,
// which a rep is not expected to have yet. So the unit here is the deal:
//
//   - Budget, Authority, Need and Timing each take the best answer any scored
//     call on that deal got (asked > partially > not asked), over its whole life.
//   - A deal still in Qualify or Discovery is "early": what it has counts as
//     credit, what it lacks is not due yet and is never held against the rep.
//   - A deal that reached Quote, Driving to Close, Contract or Won is "graded":
//     all four are due. It belongs to the quarter it first left Discovery.
//   - A deal lost (or sent to the greenhouse) without ever leaving Discovery is
//     left out.
//
// Only the DS sales pipeline is read; its stage ids are the only ones we know
// the meaning of.

import { hsGate, MAX_RETRIES, retryDelay } from './hs-limit.js';

const PORTAL = '2675906';
const PIPELINE = '23928898';
export const STAGES = {
  '56188255': 'Qualify', '56188256': 'Discovery', '56188257': 'Quote',
  '1301242997': 'Driving to Close', '85090957': 'Contract', '56188260': 'Closed won',
  '70398793': 'Greenhouse', '56188261': 'Closed lost'
};
const EARLY = new Set(['56188255', '56188256']);
const PAST = ['56188257', '1301242997', '85090957', '56188260'];
export const ITEMS = ['budget', 'authority', 'need', 'timing'];
const RANK = { asked: 2, partially: 1 };
const LABEL = ['missing', 'partly', 'covered'];
const DEAL_PROPS = ['dealname', 'dealstage', 'pipeline', 'hubspot_owner_id', 'closedate',
  'hs_v2_date_entered_current_stage', ...PAST.map(s => 'hs_v2_date_entered_' + s)];

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function hsPost(token, path, body, attempt = 0) {
  await hsGate();
  const r = await fetch('https://api.hubapi.com' + path, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (r.status === 429 && attempt < MAX_RETRIES) { await sleep(retryDelay(attempt)); return hsPost(token, path, body, attempt + 1); }
  // 207 = some ids had nothing to return; the rest are still listed.
  if (!r.ok && r.status !== 207) throw new Error(`HubSpot ${path} ${r.status}`);
  return r.json();
}

export function quarterOf(iso) {
  const d = new Date(iso);
  return `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`;
}

// When the deal first left Discovery, or null if it never did.
function leftDiscoveryAt(p) {
  const dates = PAST.map(s => p['hs_v2_date_entered_' + s]).filter(Boolean).sort();
  if (dates.length) return dates[0];
  // In a later stage with no entry date recorded (deals created straight into it).
  if (PAST.includes(p.dealstage)) return p.hs_v2_date_entered_current_stage || p.closedate || null;
  return null;
}

// Pure: meetings [{id, rep_id, call_bant_*}], dealIdsByMeeting {meetingId: [dealId]},
// deals {dealId: properties}. Returns the deals that count and what was left out.
export function gradeDeals(meetings, dealIdsByMeeting, deals, reps) {
  const byDeal = new Map();
  let noDeal = 0;
  for (const m of meetings) {
    const ids = dealIdsByMeeting[m.id] || [];
    if (!ids.length) noDeal++;
    for (const id of ids) { if (!byDeal.has(id)) byDeal.set(id, []); byDeal.get(id).push(m); }
  }
  const out = [];
  const leftOut = { calls_without_deal: noDeal, other_pipeline: 0, lost_in_discovery: 0, no_rep: 0 };
  for (const [id, calls] of byDeal) {
    const p = deals[id];
    if (!p || p.pipeline !== PIPELINE) { leftOut.other_pipeline++; continue; }
    const left = leftDiscoveryAt(p);
    const state = EARLY.has(p.dealstage) ? 'early' : (left ? 'graded' : null);
    if (!state) { leftOut.lost_in_discovery++; continue; }
    // The deal's owner; if that is not one of the scored reps, whoever led most of its calls.
    let rep = String(p.hubspot_owner_id || '');
    if (!reps.includes(rep)) {
      const n = {};
      for (const c of calls) n[c.rep_id] = (n[c.rep_id] || 0) + 1;
      rep = Object.keys(n).sort((a, b) => n[b] - n[a])[0] || '';
    }
    if (!reps.includes(rep)) { leftOut.no_rep++; continue; }
    const items = {};
    for (const it of ITEMS) items[it] = LABEL[Math.max(0, ...calls.map(c => RANK[c['call_bant_' + it]] || 0))];
    out.push({
      id, name: p.dealname || 'Untitled deal', rep_id: rep, stage: STAGES[p.dealstage] || 'Other', state,
      quarter: state === 'graded' ? quarterOf(left) : null, items, calls: calls.length,
      url: `https://app.hubspot.com/contacts/${PORTAL}/record/0-3/${id}`
    });
  }
  return { deals: out, left_out: leftOut };
}

export async function bantByDeal(token, meetings, reps) {
  const ids = meetings.map(m => String(m.id));
  const dealIdsByMeeting = {};
  for (let i = 0; i < ids.length; i += 100) {
    const j = await hsPost(token, '/crm/v4/associations/meetings/deals/batch/read', { inputs: ids.slice(i, i + 100).map(id => ({ id })) });
    for (const row of j.results || []) dealIdsByMeeting[String(row.from.id)] = (row.to || []).map(t => String(t.toObjectId));
  }
  const dealIds = [...new Set(Object.values(dealIdsByMeeting).flat())];
  const deals = {};
  for (let i = 0; i < dealIds.length; i += 100) {
    const j = await hsPost(token, '/crm/v3/objects/deals/batch/read', { properties: DEAL_PROPS, inputs: dealIds.slice(i, i + 100).map(id => ({ id })) });
    for (const d of j.results || []) deals[String(d.id)] = d.properties;
  }
  const graded = gradeDeals(meetings, dealIdsByMeeting, deals, reps);
  return { ...graded, current_quarter: quarterOf(new Date().toISOString()), scored_calls: meetings.length };
}
