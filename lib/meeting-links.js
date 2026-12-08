// Where a HubSpot meeting or phone call can be opened.
//
// A meeting or call has no page of its own in HubSpot: /record/0-47/<id>
// answers "that page is nowhere to be found". It lives on the timeline of the records
// it is attached to, so the link has to go to one of those, with ?engagement=
// pointing at the meeting. Order of preference: its deal, then its company,
// then a contact. A meeting attached to nothing gets no link.

import { hsGate, MAX_RETRIES, retryDelay } from './hs-limit.js';

const PORTAL = '2675906';
const TARGETS = [['deals', '0-3'], ['companies', '0-2'], ['contacts', '0-1']];
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function recordUrl(typeId, recordId, meetingId) {
  return `https://app.hubspot.com/contacts/${PORTAL}/record/${typeId}/${recordId}/?engagement=${meetingId}`;
}

async function associated(token, from, to, ids, attempt = 0) {
  await hsGate();
  const r = await fetch(`https://api.hubapi.com/crm/v4/associations/${from}/${to}/batch/read`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputs: ids.map(id => ({ id })) })
  });
  if (r.status === 429 && attempt < MAX_RETRIES) { await sleep(retryDelay(attempt)); return associated(token, from, to, ids, attempt + 1); }
  // 207 = some of the meetings have no such association; the ones that do are still listed.
  if (!r.ok && r.status !== 207) throw new Error(`HubSpot associations ${r.status}`);
  const out = new Map();
  for (const row of (await r.json()).results || []) {
    const first = (row.to || [])[0];
    if (first) out.set(String(row.from.id), String(first.toObjectId));
  }
  return out;
}

// { meetingId: url } for every meeting that is attached to something.
// Never throws: a meeting we cannot place simply has no link.
export async function meetingUrls(token, meetingIds, from = 'meetings') {
  const urls = {};
  let left = [...new Set(meetingIds.map(String))];
  try {
    for (const [to, typeId] of TARGETS) {
      if (!left.length) break;
      for (let i = 0; i < left.length; i += 100) {
        const found = await associated(token, from, to, left.slice(i, i + 100));
        for (const [meetingId, recordId] of found) urls[meetingId] = recordUrl(typeId, recordId, meetingId);
      }
      left = left.filter(id => !urls[id]);
    }
  } catch (e) {
    console.error('[meeting links]', e.message);
  }
  return urls;
}
export const callUrls = (token, callIds) => meetingUrls(token, callIds, 'calls');
