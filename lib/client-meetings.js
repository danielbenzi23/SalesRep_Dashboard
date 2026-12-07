// Which HubSpot "meetings" are meetings with a client.
//
// The calendar sync turns every calendar entry into a HubSpot meeting, so the
// raw count mixes three things. Measured over 30 days (Nov 2026), 182 records:
//
//   41  internal conversations (no contact attached at all)
//   41  personal calendar entries (kids' games, travel, errands), each shared
//       with a family member whose address HubSpot had saved as a contact
//  100  meetings with someone outside the company
//
// A meeting counts as a client meeting when at least one attached contact is
// external: not a company address, and not on the short list of contacts that
// only appear because a personal calendar is shared with them.
//
// Not perfect: a webinar, a PR agency call or a candidate interview has an
// external contact too, and still counts.

import { hsGate, MAX_RETRIES, retryDelay } from './hs-limit.js';

const INTERNAL_DOMAINS = ['degreesight.com'];

// Contacts that exist only because a rep shares a personal calendar with them.
// Add more ids in the NON_CLIENT_CONTACT_IDS environment variable (comma
// separated) without touching the code.
const NON_CLIENT_CONTACT_IDS = new Set([
  '236419720593',
  ...String(process.env.NON_CLIENT_CONTACT_IDS || '').split(',').map(s => s.trim()).filter(Boolean)
]);

const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function hsPost(token, path, body, attempt = 0) {
  await hsGate();
  const r = await fetch(`https://api.hubapi.com${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (r.status === 429 && attempt < MAX_RETRIES) {
    await sleep(retryDelay(attempt));
    return hsPost(token, path, body, attempt + 1);
  }
  // 207 is a partial batch answer (some ids had nothing); the body is still usable.
  if (!r.ok && r.status !== 207) throw new Error(`HubSpot ${path} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

export function isExternalContact(id, email) {
  if (NON_CLIENT_CONTACT_IDS.has(String(id))) return false;
  const domain = String(email || '').toLowerCase().split('@')[1] || '';
  // A contact with no address is still a person outside the team.
  return !INTERNAL_DOMAINS.includes(domain);
}

// Ids (as strings) of the given meetings that are client meetings.
// Returns null when HubSpot refuses the lookup, so the caller can fall back to
// counting every meeting and say so, instead of showing zero.
export async function clientMeetingIds(token, meetingIds) {
  const ids = Array.from(new Set(meetingIds.map(String)));
  if (!ids.length) return new Set();
  try {
    const contactsOf = {};
    for (let i = 0; i < ids.length; i += 100) {
      const r = await hsPost(token, '/crm/v4/associations/meetings/contacts/batch/read',
        { inputs: ids.slice(i, i + 100).map(id => ({ id })) });
      for (const row of (r.results || [])) {
        contactsOf[String(row.from.id)] = (row.to || []).map(t => String(t.toObjectId));
      }
    }
    const contactIds = Array.from(new Set(Object.values(contactsOf).flat()));
    const email = {};
    for (let i = 0; i < contactIds.length; i += 100) {
      const r = await hsPost(token, '/crm/v3/objects/contacts/batch/read',
        { properties: ['email'], inputs: contactIds.slice(i, i + 100).map(id => ({ id })) });
      for (const c of (r.results || [])) email[String(c.id)] = (c.properties || {}).email || '';
    }
    const out = new Set();
    for (const id of ids) {
      if ((contactsOf[id] || []).some(cid => isExternalContact(cid, email[cid]))) out.add(id);
    }
    return out;
  } catch (e) {
    console.error('[client-meetings] lookup failed:', e.message);
    return null;
  }
}
