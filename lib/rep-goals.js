// Rep activity goals (set by Drew, Dec 2026). Per rep, DS Sales Team pipeline:
//
//   1. New deals created: 2 per week
//   2. Open deals: 60 or more at all times            (yes / no)
//   3. Deals at Quote stage or later: 20 or more      (yes / no)
//
// A new deal only counts toward goal 1 when it is backed by real activity: at
// least one meeting or call associated with the deal in HubSpot. Deals created
// without one are still listed, flagged, so nobody is rewarded for creating a
// deal just to hit the number.
//
// This file is shared word for word by the sales dashboard and the RevOps
// dashboard, so both always report the same numbers. Change it in both.

export const REP_GOALS = { newDealsPerWeek: 2, openDealsMin: 60, quoteOrLaterMin: 20 };

const DS_PIPELINE = '23928898';
const WON = '56188260';
const LOST = '56188261';
// "Go to Green House" is the exit stage: the deal has left the sales motion,
// so it is not open pipeline even though HubSpot has not closed it.
const GREEN_HOUSE_EXIT = '70398793';
// Quote, Driving to Close, Contract.
export const QUOTE_OR_LATER = ['56188257', '1301242997', '85090957'];

const DAY = 86400000;
const HISTORY_WEEKS = 4;          // completed weeks shown next to the current one
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Weeks run Sunday to Saturday (UTC), the same week the rest of the sales
// dashboard uses.
export function weekStartUTC(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - d.getUTCDay());
}

// Requests start a quarter of a second apart: HubSpot allows about 5 searches
// per second for the whole account, shared with everything else that uses it.
let nextStart = 0;
async function gate() {
  const now = Date.now();
  const at = Math.max(now, nextStart);
  nextStart = at + 250;
  if (at > now) await sleep(at - now);
}

async function hs(token, path, body, attempt = 0) {
  await gate();
  const r = await fetch(`https://api.hubapi.com${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (r.status === 429 && attempt < 9) {
    await sleep(Math.min(5000, 500 * Math.pow(1.5, attempt)) + Math.random() * 400);
    return hs(token, path, body, attempt + 1);
  }
  if (!r.ok) throw new Error(`HubSpot ${path} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function searchDeals(token, filters, properties) {
  const out = [];
  let after;
  for (let page = 0; page < 30; page++) {
    const body = { filterGroups: [{ filters }], properties, limit: 100,
      sorts: [{ propertyName: 'hs_object_id', direction: 'ASCENDING' }] };
    if (after) body.after = after;
    const r = await hs(token, '/crm/v3/objects/deals/search', body);
    for (const d of (r.results || [])) out.push({ id: String(d.id), ...d.properties });
    after = r.paging && r.paging.next && r.paging.next.after;
    if (!after) break;
  }
  return out;
}

// Ids of the given deals that have at least one associated meeting or call.
// Returns null when HubSpot refuses the lookup, so the caller can say "could
// not verify" instead of reporting every deal as unbacked.
async function dealsWithMeetingOrCall(token, dealIds) {
  const backed = new Set();
  try {
    for (const type of ['meetings', 'calls']) {
      for (let i = 0; i < dealIds.length; i += 100) {
        const r = await hs(token, `/crm/v4/associations/deals/${type}/batch/read`,
          { inputs: dealIds.slice(i, i + 100).map(id => ({ id })) });
        for (const row of (r.results || [])) {
          if ((row.to || []).length) backed.add(String(row.from.id));
        }
      }
    }
  } catch (e) {
    console.error('[rep-goals] association lookup failed:', e.message);
    return null;
  }
  return backed;
}

// Pure: turns fetched deals into the per-rep goal report.
export function computeRepGoals({ repIds, names = {}, openDeals = [], newDeals = [], backedIds = null, now = Date.now() }) {
  const thisWeek = weekStartUTC(now);
  const weekStarts = [];
  for (let i = HISTORY_WEEKS; i >= 0; i--) weekStarts.push(thisWeek - i * 7 * DAY);
  const verified = backedIds instanceof Set;

  const reps = repIds.map(id => {
    const mineOpen = openDeals.filter(d => String(d.hubspot_owner_id) === String(id));
    const quote = mineOpen.filter(d => QUOTE_OR_LATER.includes(d.dealstage));
    const mineNew = newDeals.filter(d => String(d.hubspot_owner_id) === String(id));

    const weeks = weekStarts.map(ws => {
      const created = mineNew.filter(d => {
        const t = Date.parse(d.createdate || '');
        return Number.isFinite(t) && t >= ws && t < ws + 7 * DAY;
      }).map(d => ({
        id: d.id, name: d.dealname || '(no name)', created: d.createdate,
        backed: verified ? backedIds.has(String(d.id)) : null
      })).sort((a, b) => String(a.created).localeCompare(String(b.created)));
      // When activity could not be checked, fall back to the plain count
      // rather than showing zero.
      const counted = verified ? created.filter(d => d.backed).length : created.length;
      return {
        week_start: new Date(ws).toISOString().slice(0, 10),
        current: ws === thisWeek,
        created: created.length, counted,
        met: counted >= REP_GOALS.newDealsPerWeek,
        deals: created
      };
    });

    return {
      owner_id: String(id), name: names[id] || `Owner ${id}`,
      new_deals: { target: REP_GOALS.newDealsPerWeek, this_week: weeks[weeks.length - 1], previous_weeks: weeks.slice(0, -1) },
      open_deals: { target: REP_GOALS.openDealsMin, count: mineOpen.length, met: mineOpen.length >= REP_GOALS.openDealsMin },
      quote_or_later: { target: REP_GOALS.quoteOrLaterMin, count: quote.length, met: quote.length >= REP_GOALS.quoteOrLaterMin }
    };
  });

  return {
    goals: REP_GOALS,
    activity_verified: verified,
    week_start: new Date(thisWeek).toISOString().slice(0, 10),
    week_end: new Date(thisWeek + 6 * DAY).toISOString().slice(0, 10),
    as_of: new Date(now).toISOString(),
    reps
  };
}

export async function fetchRepGoals(token, repIds, names, now = Date.now()) {
  const scope = [
    { propertyName: 'pipeline', operator: 'EQ', value: DS_PIPELINE },
    { propertyName: 'hubspot_owner_id', operator: 'IN', values: repIds.map(String) }
  ];
  const since = weekStartUTC(now) - HISTORY_WEEKS * 7 * DAY;
  const [openDeals, newDeals] = await Promise.all([
    searchDeals(token, [...scope,
      { propertyName: 'dealstage', operator: 'NOT_IN', values: [WON, LOST, GREEN_HOUSE_EXIT] }
    ], ['dealstage', 'hubspot_owner_id']),
    searchDeals(token, [...scope,
      { propertyName: 'createdate', operator: 'GTE', value: String(since) }
    ], ['dealname', 'createdate', 'dealstage', 'hubspot_owner_id'])
  ]);
  const backedIds = newDeals.length ? await dealsWithMeetingOrCall(token, newDeals.map(d => d.id)) : new Set();
  return computeRepGoals({ repIds, names, openDeals, newDeals, backedIds, now });
}
