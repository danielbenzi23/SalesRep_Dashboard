// Team overview: one row per rep, one total row. The numbers Cody asked to see
// first when the dashboard opens: who is doing what (calls, emails sent, client
// meetings), Drew's three goals, and each rep's pipeline, weighted pipeline and
// closed won.
//
// Everyone signed in sees the whole team here, reps included: the point is that
// each rep can see where they stand next to the others.

import { fetchRepGoals } from './rep-goals.js';
import { clientMeetingIds, hsPost } from './client-meetings.js';

const DS_PIPELINE = '23928898';
const WON = '56188260';
const LOST = '56188261';
const GREEN_HOUSE_EXIT = '70398793';
const DAY = 86400000;
export const ACTIVITY_DAYS = 30;

async function searchAll(token, object, filters, properties, maxPages = 30) {
  const out = [];
  let after;
  for (let page = 0; page < maxPages; page++) {
    const body = { filterGroups: [{ filters }], properties, limit: 100,
      sorts: [{ propertyName: 'hs_object_id', direction: 'ASCENDING' }] };
    if (after) body.after = after;
    const r = await hsPost(token, `/crm/v3/objects/${object}/search`, body);
    for (const d of (r.results || [])) out.push({ id: String(d.id), ...d.properties });
    after = r.paging && r.paging.next && r.paging.next.after;
    if (!after) break;
  }
  return out;
}

async function countFor(token, object, filters) {
  const r = await hsPost(token, `/crm/v3/objects/${object}/search`,
    { filterGroups: [{ filters }], properties: [], limit: 1 });
  return r.total || 0;
}

// Pure: fetched records in, table out.
export function computeTeamOverview({ repIds, names = {}, calls = {}, emails = {}, meetings = [], clientIds = null,
                                      openDeals = [], wonDeals = [], goals = null, stageProbability = {}, now = Date.now() }) {
  const goalsByRep = {};
  for (const g of ((goals && goals.reps) || [])) goalsByRep[g.owner_id] = g;
  const money = d => parseFloat(d.amount || 0) || 0;

  const reps = repIds.map(id => {
    const sid = String(id);
    const mine = d => String(d.hubspot_owner_id) === sid;
    const myMeetings = meetings.filter(mine).filter(m => !clientIds || clientIds.has(String(m.id)));
    const open = openDeals.filter(mine);
    const won = wonDeals.filter(mine);
    const g = goalsByRep[sid];
    return {
      owner_id: sid, name: names[id] || `Owner ${id}`,
      calls: calls[sid] || 0,
      emails_sent: emails[sid] || 0,
      client_meetings: myMeetings.length,
      new_deals_week: g ? g.new_deals.this_week.counted : null,
      new_deals_met: g ? g.new_deals.this_week.met : null,
      open_deals: open.length,
      open_deals_met: g ? g.open_deals.met : null,
      quote_or_later: g ? g.quote_or_later.count : null,
      quote_or_later_met: g ? g.quote_or_later.met : null,
      pipeline: Math.round(open.reduce((s, d) => s + money(d), 0)),
      weighted: Math.round(open.reduce((s, d) => s + money(d) * (stageProbability[d.dealstage] ?? 0), 0)),
      won_ytd: Math.round(won.reduce((s, d) => s + money(d), 0)),
      won_ytd_count: won.length
    };
  });

  const sum = k => reps.reduce((s, r) => s + (r[k] || 0), 0);
  const total = { name: 'Team total' };
  for (const k of ['calls', 'emails_sent', 'client_meetings', 'new_deals_week', 'open_deals', 'quote_or_later',
                   'pipeline', 'weighted', 'won_ytd', 'won_ytd_count']) total[k] = sum(k);

  return {
    as_of: new Date(now).toISOString(),
    activity_days: ACTIVITY_DAYS,
    week_start: goals ? goals.week_start : null,
    targets: goals ? goals.goals : null,
    meetings_verified: clientIds instanceof Set,
    deals_activity_verified: goals ? goals.activity_verified : null,
    reps, total
  };
}

export async function fetchTeamOverview(token, repIds, names, stageProbability, now = Date.now()) {
  const ids = repIds.map(String);
  const since = new Date(now - ACTIVITY_DAYS * DAY).toISOString();
  const until = new Date(now).toISOString();
  const yearStart = new Date(Date.UTC(new Date(now).getUTCFullYear(), 0, 1)).toISOString();
  const owners = { propertyName: 'hubspot_owner_id', operator: 'IN', values: ids };
  const window = prop => ({ propertyName: prop, operator: 'BETWEEN', value: since, highValue: until });
  const pipeline = { propertyName: 'pipeline', operator: 'EQ', value: DS_PIPELINE };

  const perRep = async (object, extra) => {
    const out = {};
    await Promise.all(ids.map(async id => {
      out[id] = await countFor(token, object,
        [{ propertyName: 'hubspot_owner_id', operator: 'EQ', value: id }, window('hs_timestamp'), ...extra]);
    }));
    return out;
  };

  // The goals run first and on their own: they pace their own requests, and
  // two paced queues side by side would add up to twice the allowance.
  const goals = await fetchRepGoals(token, ids, names, now);
  const [callRows, emails, meetings, openDeals, wonDeals] = await Promise.all([
    // One search for every rep's calls (there are few) instead of one per rep.
    searchAll(token, 'calls', [owners, window('hs_timestamp')], ['hubspot_owner_id'], 10),
    // Sent only. Replies that land in the rep's inbox are logged as emails too
    // and were more than half of the raw count.
    perRep('emails', [{ propertyName: 'hs_email_direction', operator: 'EQ', value: 'EMAIL' }]),
    searchAll(token, 'meetings', [owners, window('hs_meeting_start_time')], ['hubspot_owner_id']),
    searchAll(token, 'deals', [pipeline, owners,
      { propertyName: 'dealstage', operator: 'NOT_IN', values: [WON, LOST, GREEN_HOUSE_EXIT] }],
      ['amount', 'dealstage', 'hubspot_owner_id']),
    searchAll(token, 'deals', [pipeline, owners,
      { propertyName: 'dealstage', operator: 'EQ', value: WON },
      { propertyName: 'closedate', operator: 'GTE', value: yearStart }],
      ['amount', 'hubspot_owner_id'])
  ]);
  const calls = {};
  for (const c of callRows) calls[String(c.hubspot_owner_id)] = (calls[String(c.hubspot_owner_id)] || 0) + 1;
  const clientIds = await clientMeetingIds(token, meetings.map(m => m.id));
  return computeTeamOverview({ repIds: ids, names, calls, emails, meetings, clientIds,
    openDeals, wonDeals, goals, stageProbability, now });
}
