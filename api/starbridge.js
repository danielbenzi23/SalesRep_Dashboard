// /api/starbridge — combined signals + buyer-search + buyer-summary (was 3 functions)
// GET /api/starbridge?action=signals  → top recent signals across org
// GET /api/starbridge?action=search&q=X → search buyers by name
// GET /api/starbridge?action=summary&buyerId=X → buyer AI summary + recent signals
// GET /api/starbridge?action=dossier&buyerId=X&buyerName=Y → full account dossier JSON
//   (Starbridge + HubSpot + Claude synthesis, follows Weekly Signal Dossiers rules)

import { verifyAuthCookie, OWNER_ID_TO_NAME } from '../lib/auth.js';
import {
  listTopRecentSignals,
  searchBuyers,
  getBuyerSummary,
  listRecentBuyerSignals,
  getBuyerAttributes,
  getBuyerAttribute
} from '../lib/starbridge.js';

export const config = { maxDuration: 300 };

// ---------- Google Drive client (service account, zero deps) ----------
// Env: GOOGLE_SA_EMAIL, GOOGLE_SA_PRIVATE_KEY (keep \n escapes), DRIVE_FOLDER_ID
import crypto from 'node:crypto';

let _gdToken = null; // { token, exp }
function _b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function driveToken() {
  const email = process.env.GOOGLE_SA_EMAIL;
  let key = process.env.GOOGLE_SA_PRIVATE_KEY;
  if (!email || !key) throw new Error('GOOGLE_SA_EMAIL / GOOGLE_SA_PRIVATE_KEY not set');
  key = key.replace(/\\n/g, '\n');
  const now = Math.floor(Date.now() / 1000);
  if (_gdToken && _gdToken.exp > now + 60) return _gdToken.token;
  const header = _b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = _b64url(JSON.stringify({
    iss: email, scope: 'https://www.googleapis.com/auth/drive',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  const jwt = `${header}.${claims}.${_b64url(signer.sign(key))}`;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${jwt}`
  });
  if (!r.ok) throw new Error(`Google token ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  _gdToken = { token: j.access_token, exp: now + (j.expires_in || 3600) };
  return _gdToken.token;
}
async function driveFetch(path, opts = {}) {
  const token = await driveToken();
  const r = await fetch(`https://www.googleapis.com/drive/v3${path}`, {
    ...opts, headers: { Authorization: `Bearer ${token}`, ...(opts.headers || {}) }
  });
  if (!r.ok) throw new Error(`Drive ${path.split('?')[0]} ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r;
}
function _gdEsc(name) { return name.replace(/'/g, "\\'"); }
function rootFolderId() {
  const id = process.env.DRIVE_FOLDER_ID;
  if (!id) throw new Error('DRIVE_FOLDER_ID not set');
  return id;
}
async function findChild(parentId, name, { folderOnly = false } = {}) {
  const q = encodeURIComponent(
    `'${parentId}' in parents and name = '${_gdEsc(name)}' and trashed = false` +
    (folderOnly ? ` and mimeType = 'application/vnd.google-apps.folder'` : '')
  );
  const r = await driveFetch(`/files?q=${q}&fields=files(id,name,mimeType,modifiedTime)&supportsAllDrives=true&includeItemsFromAllDrives=true&pageSize=5`);
  return ((await r.json()).files || [])[0] || null;
}
async function ensureFolder(parentId, name) {
  const existing = await findChild(parentId, name, { folderOnly: true });
  if (existing) return existing.id;
  const r = await driveFetch(`/files?supportsAllDrives=true&fields=id`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] })
  });
  return (await r.json()).id;
}
async function listFolders(parentId) {
  const q = encodeURIComponent(`'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
  const r = await driveFetch(`/files?q=${q}&fields=files(id,name,modifiedTime)&supportsAllDrives=true&includeItemsFromAllDrives=true&pageSize=100`);
  return ((await r.json()).files || []);
}
// Upload (create or overwrite-by-name) into a folder. content: Buffer.
async function uploadFile(folderId, name, content, mimeType) {
  const existing = await findChild(folderId, name);
  const token = await driveToken();
  const boundary = '-------dsb' + Date.now();
  const metadata = existing ? { name } : { name, parents: [folderId] };
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${boundary}--`)
  ]);
  const uploadUrl = existing
    ? `https://www.googleapis.com/upload/drive/v3/files/${existing.id}?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink`
    : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink`;
  const r = await fetch(uploadUrl, {
    method: existing ? 'PATCH' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body
  });
  if (!r.ok) throw new Error(`Drive upload ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
async function downloadFile(fileId) {
  const r = await driveFetch(`/files/${fileId}?alt=media&supportsAllDrives=true`);
  return Buffer.from(await r.arrayBuffer());
}
function folderUrl(folderId) { return `https://drive.google.com/drive/folders/${folderId}`; }
// ---------- end Google Drive client ----------

// ---------- Vercel Blob storage (weekly pipeline) ----------
// Blob is the system of record for the weekly pipeline (BLOB_READ_WRITE_TOKEN
// already configured for lead-scoring). Google Drive is a MIRROR, populated by
// an n8n workflow acting as Daniel (user OAuth) — service accounts cannot
// create files in My Drive folders.
import { put as blobPutRaw, list as blobListRawSdk } from '@vercel/blob';

// Weekly pipeline uses the PUBLIC store (sales-weekly-public) via its own
// token env — the default BLOB_READ_WRITE_TOKEN points at the private store.
const WEEKLY_BLOB_TOKEN = () => process.env.WEEKLYBLOB_READ_WRITE_TOKEN || process.env.BLOB_READ_WRITE_TOKEN;

async function blobPut(pathname, buf, contentType) {
  return blobPutRaw(pathname, buf, {
    access: 'public', addRandomSuffix: false, allowOverwrite: true,
    contentType, cacheControlMaxAge: 60, token: WEEKLY_BLOB_TOKEN()
  });
}
async function blobListRaw(opts) {
  return blobListRawSdk({ ...opts, token: WEEKLY_BLOB_TOKEN() });
}
async function blobFind(pathname) {
  const { blobs } = await blobListRaw({ prefix: pathname, limit: 10 });
  return blobs.find(b => b.pathname === pathname) || null;
}
async function blobReadJson(pathname) {
  const b = await blobFind(pathname);
  if (!b) return null;
  try {
    const r = await fetch(`${b.url}?ts=${Date.now()}`, { cache: 'no-store' });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}
const DRIVE_FOLDER_LINK = process.env.DRIVE_FOLDER_URL || 'https://drive.google.com/drive/folders/1Cz6Ln3XB3v7xhAE45jfaqjuXMB8ZZVle';

// ---------- HubSpot helpers (dossier) ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function hsSearch(hsToken, obj, body, attempt = 0) {
  const r = await fetch(`https://api.hubapi.com/crm/v3/objects/${obj}/search`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hsToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (r.status === 429 && attempt < 5) {
    await sleep(Math.min(5000, 500 * Math.pow(1.6, attempt)));
    return hsSearch(hsToken, obj, body, attempt + 1);
  }
  if (!r.ok) throw new Error(`HubSpot ${obj} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function hsAssociations(hsToken, fromType, fromId, toType) {
  const r = await fetch(`https://api.hubapi.com/crm/v4/objects/${fromType}/${fromId}/associations/${toType}?limit=50`, {
    headers: { Authorization: `Bearer ${hsToken}` }
  });
  if (!r.ok) return [];
  const j = await r.json();
  return (j.results || []).map(x => x.toObjectId);
}

async function hsBatchRead(hsToken, obj, ids, properties) {
  if (!ids.length) return [];
  const r = await fetch(`https://api.hubapi.com/crm/v3/objects/${obj}/batch/read`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hsToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputs: ids.slice(0, 50).map(id => ({ id: String(id) })), properties })
  });
  if (!r.ok) return [];
  const j = await r.json();
  return (j.results || []).map(x => ({ id: x.id, ...x.properties }));
}

// Meeting/agenda noise that shows up appended to institution names in signals
const MEETING_NOISE = /\b(academic senate|board of (trustees|regents|education|supervisors|governors)|board meeting|regular meeting|special meeting|committee meeting|committee|curriculum|organizational|agenda and minutes|agenda|minutes|meeting|notice|packet|revised|executive|district technology|institutional effectiveness|student success|session)\b/gi;
// Words that usually END the institution name
const INSTITUTION_TAIL = /^(.*?\b(?:community college district|community college|college|university|universities|institute|institution|school district|school|district|system|academy|seminary|conservatory)\b)/i;

// Contract/purchase signals read "… at <Institution> from <Vendor>"
const CONTRACT_PATTERN = /\bat\s+(.+?)\s+from\b/i;
// A candidate made only of these words would match the wrong company
const GENERIC_WORDS = new Set(['board', 'of', 'the', 'district', 'committee', 'curriculum',
  'organizational', 'meeting', 'agenda', 'minutes', 'purchase', 'at', 'from', 'senate',
  'academic', 'executive', 'revised', 'regular', 'special', 'notice', 'packet', 'council',
  'education', 'higher', 'and', 'session', 'trustees', 'regents', 'supervisors', 'governors',
  'technology', 'institutional', 'effectiveness', 'student', 'success', 'system', 'software',
  'renewal', 'services', 'service', 'contract', 'award', 'for', 'new', 'general', 'state',
  // Institution keywords are meaningless on their own ("University", "College")
  'university', 'universities', 'college', 'school', 'institute', 'institution', 'academy',
  'seminary', 'conservatory', 'community', 'administration']);
const isTooGeneric = s => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
  .filter(Boolean).every(w => GENERIC_WORDS.has(w));

// Ordered list of names to try against HubSpot, longest (most specific) first
function companyNameCandidates(raw) {
  const name = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!name) return [];
  const out = [name];
  const contract = name.match(CONTRACT_PATTERN);
  if (contract && contract[1]) out.push(contract[1].trim());
  const tail = name.match(INSTITUTION_TAIL);
  if (tail && tail[1] && tail[1].length < name.length) out.push(tail[1].trim());
  const stripped = name.replace(MEETING_NOISE, ' ').replace(/\s+/g, ' ').replace(/[-–—,:;|]+\s*$/, '').trim();
  if (stripped && stripped !== name) {
    out.push(stripped);
    const strippedTail = stripped.match(INSTITUTION_TAIL);
    if (strippedTail && strippedTail[1]) out.push(strippedTail[1].trim());
  }
  const words = name.split(' ');
  if (words.length > 2) out.push(words.slice(0, 2).join(' '));
  // Dedupe, drop junk/generic, keep order (most specific first)
  const seen = new Set();
  return out
    .map(s => s.replace(/[-–—,:;|]+\s*$/, '').trim())
    .filter(s => s.length >= 4 && !isTooGeneric(s) && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase()))
    .slice(0, 5);
}

// HubSpot stores either "CA" or "California" — normalize to the 2-letter code
const STATE_NAME_TO_CODE = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO',
  connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC', florida: 'FL', georgia: 'GA',
  hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY',
  louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN',
  mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH',
  'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND',
  ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI',
  'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT',
  vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY'
};
function normalizeState(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  if (/^[A-Za-z]{2}$/.test(s)) return s.toUpperCase();
  return STATE_NAME_TO_CODE[s.toLowerCase()] || '';
}

// Fetch HubSpot company + contacts + deals + resolve ownership per the
// Weekly Signal Dossiers routing rules (company owner supersedes contact;
// closed-won = skip flag; open deal = keep owner; else Cody→Charles).
async function fetchHubSpotCompanyData(hsToken, schoolName) {
  const out = { company: null, contacts: [], deals: [], owner_name: null, destination_owner: null, deal_state: 'none', skip_reason: null };
  try {
    // Signal feeds hand us meeting/agenda titles ("Yuba College Academic Senate
    // Agenda and Minutes"), and a CONTAINS_TOKEN on the whole phrase matches
    // nothing. Try progressively shorter candidates until HubSpot finds the
    // institution, so ownership routing works even for those rows.
    let company = null;
    for (const candidate of companyNameCandidates(schoolName)) {
      const cr = await hsSearch(hsToken, 'companies', {
        filterGroups: [
          { filters: [{ propertyName: 'name', operator: 'CONTAINS_TOKEN', value: candidate }] }
        ],
        properties: ['name', 'domain', 'hubspot_owner_id', 'lifecyclestage', 'city', 'state'],
        limit: 3
      });
      const hits = cr.results || [];
      if (hits.length) {
        // Prefer the shortest name (closest to the bare institution)
        company = hits.slice().sort((a, b) =>
          (a.properties.name || '').length - (b.properties.name || '').length)[0];
        out.matched_via = candidate === schoolName ? 'full_name' : `candidate: ${candidate}`;
        break;
      }
    }
    if (!company) return out;
    out.company = { id: company.id, ...company.properties };
    const ownerId = company.properties.hubspot_owner_id;
    out.owner_name = OWNER_ID_TO_NAME[ownerId] || (ownerId ? `Owner ${ownerId}` : null);

    // Contacts + deals in parallel
    const [contactIds, dealIds] = await Promise.all([
      hsAssociations(hsToken, 'companies', company.id, 'contacts'),
      hsAssociations(hsToken, 'companies', company.id, 'deals')
    ]);
    const [contacts, deals] = await Promise.all([
      hsBatchRead(hsToken, 'contacts', contactIds, ['firstname', 'lastname', 'email', 'jobtitle']),
      hsBatchRead(hsToken, 'deals', dealIds, ['dealname', 'dealstage', 'amount', 'closedate', 'pipeline'])
    ]);
    out.contacts = contacts.map(c => ({
      name: [c.firstname, c.lastname].filter(Boolean).join(' '),
      email: c.email || null, title: c.jobtitle || null
    })).filter(c => c.name || c.email);
    out.deals = deals;

    // Deal-state routing (WON stage id 56188260, LOST 56188261 on DS pipeline;
    // fall back to name matching for other pipelines)
    const isWon = d => d.dealstage === '56188260' || /won/i.test(d.dealstage || '');
    const isLost = d => d.dealstage === '56188261' || /lost/i.test(d.dealstage || '');
    if (deals.some(isWon)) { out.deal_state = 'closed_won'; out.skip_reason = 'Company already has a closed-won deal'; }
    else if (deals.some(d => !isWon(d) && !isLost(d))) out.deal_state = 'open';
    else if (deals.length) out.deal_state = 'closed_lost_only';

    // Reassignment: Cody → Charles only when no open deal
    if (out.deal_state === 'open' || out.deal_state === 'closed_won') {
      out.destination_owner = out.owner_name;
    } else {
      out.destination_owner = (out.owner_name === 'Cody Bennett') ? 'Charles Ramos' : (out.owner_name || null);
    }
  } catch (e) {
    out._error = e.message;
  }
  return out;
}

// ---------- Server-side dossier HTML + PDF (for the automatic weekly cron) ----------
const DS_LOGO_URL = 'https://2675906.fs1.hubspotusercontent-na1.net/hubfs/2675906/Ed%20Awards/DegreeSight.png';
function escS(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
// Mirrors dossierMarkup() in sales.html — keep the two in sync when the layout changes.
function serverDossierHtml(d) {
  const doc = d.dossier || {};
  const initials = (d.school_name || '?').split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase();
  const repName = 'DegreeSight';
  const themeColors = { hot: '#C0472E', warm: '#B4700F', neutral: '#12305B' };
  const bannerBg = { hot: '#FDF0EC', warm: '#FDF6E8', neutral: '#EEF2F9' };
  const theme = doc.theme || 'neutral';
  const stat = (s) => `<div style="flex:1;min-width:110px;background:#fff;border:1px solid #E3E8F0;border-radius:10px;padding:12px 14px;"><div style="font:700 26px/1 Inter,sans-serif;color:${s.warn ? '#C0472E' : '#0A1F3C'};">${s.n || ''}</div><div style="font-size:10.5px;color:#5B6B82;margin-top:4px;line-height:1.35;">${s.l || ''}</div></div>`;
  const stackRow = (r) => `<div style="display:flex;justify-content:space-between;padding:8px 12px;border-top:1px solid #E9EDF3;font-size:12px;"><span style="color:#42526B;">${escS(r.label)}</span><b style="color:${r.ok ? '#0A7D68' : '#0A1F3C'};">${escS(r.value)}</b></div>`;
  const person = (p) => {
    const badgeColors = { owner: 'background:#E5F5F2;color:#0A7D68;', stale: 'background:#FDF0EC;color:#C0472E;', neutral: 'background:#EEF2F9;color:#12305B;' };
    return `<div style="background:#fff;border:1px solid #E3E8F0;border-radius:10px;padding:14px 16px;margin-bottom:8px;"><div style="display:flex;justify-content:space-between;align-items:center;"><b style="font-size:14px;color:#0A1F3C;">${escS(p.name)}</b><span style="font-size:9px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;padding:3px 9px;border-radius:999px;${badgeColors[p.badge_type] || badgeColors.neutral}">${escS(p.badge)}</span></div><div style="font-size:11.5px;color:#42526B;margin-top:2px;">${escS(p.role)}</div><div style="font-size:11.5px;color:#5B6B82;margin-top:6px;line-height:1.45;">${p.note || ''}</div>${p.contact ? `<div style="font-size:11px;color:#1034E5;margin-top:6px;">${escS(p.contact)}</div>` : ''}</div>`;
  };
  const chip = (c) => `<span style="display:inline-block;background:rgba(255,255,255,.12);border:1px solid rgba(255,255,255,.25);border-radius:999px;padding:4px 12px;font-size:10px;color:#fff;margin:3px 4px 3px 0;"><b>${escS(c.src)}</b> · ${escS(c.detail)}</span>`;
  const watchRow = (w, i) => `<div style="display:flex;gap:12px;background:#FDF6E8;border-radius:10px;padding:12px 14px;margin-bottom:8px;align-items:flex-start;"><div style="width:22px;height:22px;border-radius:50%;background:#B4700F;color:#fff;font:700 11px/22px Inter,sans-serif;text-align:center;flex:none;">${i + 1}</div><div style="font-size:12px;color:#42526B;line-height:1.5;">${w}</div></div>`;
  const secTitle = (t) => `<div style="display:flex;align-items:center;gap:8px;margin:18px 0 10px;"><div style="width:18px;height:2px;background:#15B4A6;"></div><div style="font:700 11px Inter,sans-serif;letter-spacing:.14em;text-transform:uppercase;color:#0A7D68;">${t}</div></div>`;
  const body = `
    <div class="dossier-page" style="background:#fff;overflow:hidden;">
      <div style="background:#0A1F3C;padding:22px 30px;display:flex;justify-content:space-between;align-items:center;">
        <img src="${DS_LOGO_URL}" alt="DegreeSight" style="height:34px;filter:brightness(0) invert(1);" />
        <div style="text-align:right;">
          <div style="font-size:9px;letter-spacing:.22em;color:#15B4A6;font-weight:700;">GO-TO-MARKET INTELLIGENCE</div>
          <div style="font:700 19px Inter,sans-serif;color:#fff;">Account Dossier</div>
          <span style="display:inline-block;margin-top:5px;border:1px solid #15B4A6;color:#15B4A6;border-radius:999px;font-size:9px;font-weight:700;letter-spacing:.14em;padding:3px 12px;">${escS((doc.tag || 'ACCOUNT REVIEW').toUpperCase())}</span>
        </div>
      </div>
      <div style="padding:14px 30px;border-bottom:1px solid #E9EDF3;font-size:11px;color:#5B6B82;">
        Prepared by <b style="color:#0A1F3C;">${escS(repName)}</b>&nbsp;&nbsp;For <b style="color:#0A1F3C;">${escS(d.prepared_for || 'Sales team')}</b>&nbsp;&nbsp;Compiled <b style="color:#0A1F3C;">${escS(d.compiled_date || '')}</b>
      </div>
      <div style="padding:20px 30px 6px;display:flex;gap:16px;align-items:center;">
        <div style="width:54px;height:54px;border:1px solid #E3E8F0;border-radius:12px;display:grid;place-items:center;font:700 18px Inter,sans-serif;color:#12305B;flex:none;">${initials}</div>
        <div><div style="font:700 26px Inter,sans-serif;color:#0A1F3C;">${escS(d.school_name)}</div><div style="font-size:12px;color:#5B6B82;margin-top:2px;">${doc.context_line || ''}</div></div>
      </div>
      <div style="margin:16px 30px;background:${bannerBg[theme]};border:1px solid ${themeColors[theme]}33;border-radius:12px;padding:14px 18px;display:flex;gap:14px;align-items:flex-start;">
        <span style="background:${themeColors[theme]};color:#fff;font:700 9px Inter,sans-serif;letter-spacing:.1em;border-radius:999px;padding:4px 12px;white-space:nowrap;flex:none;margin-top:2px;">${escS((doc.banner_label || 'WHY IT MATTERS').toUpperCase())}</span>
        <div style="font-size:12px;color:#42526B;line-height:1.55;">${doc.banner_text || ''}</div>
      </div>
      <div style="padding:0 30px;">
        ${secTitle('Read this first')}
        <div style="border-left:3px solid #15B4A6;background:#F7FAF9;border-radius:0 10px 10px 0;padding:14px 18px;">
          <div style="font:700 10px Inter,sans-serif;letter-spacing:.12em;color:#0A7D68;margin-bottom:8px;">THREE THINGS THAT DECIDE THIS ACCOUNT</div>
          <ol style="margin:0;padding-left:18px;font-size:12px;color:#42526B;line-height:1.55;">${(doc.tldr || []).map(t => `<li style="margin-bottom:6px;">${t}</li>`).join('')}</ol>
        </div>
        ${secTitle('The numbers')}
        <div style="display:flex;gap:10px;flex-wrap:wrap;">${(doc.stats || []).map(stat).join('')}</div>
        ${secTitle('Tech stack & what matters')}
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;">
          <div style="border:1px solid #E3E8F0;border-radius:10px;overflow:hidden;"><div style="background:#0A1F3C;color:#fff;font:700 10px Inter,sans-serif;letter-spacing:.1em;padding:8px 12px;">SYSTEMS ON FILE</div>${(doc.stack || []).map(stackRow).join('')}</div>
          <div style="font-size:12px;color:#42526B;line-height:1.55;">${doc.stack_matters || ''}</div>
        </div>
        ${secTitle('Who is on file')}
        ${(doc.people || []).length ? (doc.people || []).map(person).join('') : '<div style="font-size:12px;color:#5B6B82;">No contacts on file in HubSpot. Candidly, sourcing an enrollment or registrar contact is step one.</div>'}
      </div>
      <div style="background:#0A1F3C;margin-top:18px;padding:16px 30px 20px;">
        <div style="font:700 10px Inter,sans-serif;letter-spacing:.14em;color:#15B4A6;margin-bottom:8px;">HOW THIS DOSSIER WAS ASSEMBLED</div>
        <div>${(doc.provenance_chips || []).map(chip).join('')}</div>
        <div style="font-size:11px;color:rgba(255,255,255,.85);line-height:1.55;margin-top:8px;">${doc.provenance_point || ''}</div>
      </div>
    </div>
    <div class="dossier-page" style="background:#fff;overflow:hidden;padding:8px 30px 22px;">
      ${secTitle('Why they would want DegreeSight')}
      <ul style="list-style:none;margin:0;padding:0;">${(doc.fit || []).map(f => `<li style="display:flex;gap:10px;font-size:12px;color:#42526B;line-height:1.55;margin-bottom:8px;"><span style="width:8px;height:8px;border-radius:50%;background:#15B4A6;flex:none;margin-top:5px;"></span><span>${f}</span></li>`).join('')}</ul>
      ${secTitle('Watch for')}
      ${(doc.watch || []).map(watchRow).join('')}
      ${secTitle('Bring to the first call')}
      <ul style="margin:0;padding-left:18px;font-size:12px;color:#42526B;line-height:1.6;">${(doc.bring || []).map(b => `<li style="margin-bottom:6px;">${b}</li>`).join('')}</ul>
      <div style="background:#0A1F3C;border-radius:12px;padding:20px 24px;margin-top:18px;">
        <div style="font-size:14px;line-height:1.6;color:#fff;"><b style="color:#15B4A6;">${escS(doc.pull_highlight)}</b> ${doc.pull_body || ''}</div>
        <div style="font-size:10px;color:rgba(255,255,255,.55);margin-top:10px;">Strategic framing · ${escS(d.school_name)} dossier</div>
      </div>
      <div style="display:flex;justify-content:space-between;border-top:1px solid #E9EDF3;margin-top:16px;padding-top:10px;font-size:10px;color:#5B6B82;">
        <span>${doc.sources_footer || 'Sources: Starbridge, HubSpot.'}</span>
        <span><b style="color:#0A1F3C;">DegreeSight</b> · Auto-generated weekly</span>
      </div>
    </div>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&display=swap" rel="stylesheet">
    <style>
      * { box-sizing: border-box; margin: 0; }
      body { font-family: Inter, -apple-system, sans-serif; }
      .dossier-page { page-break-after: always; width: 100%; }
      .dossier-page:last-child { page-break-after: auto; }
    </style></head><body>${body}</body></html>`;
}

// Headless-Chrome PDF (puppeteer-core + @sparticuz/chromium). Dynamic import so
// interactive requests never pay the cold-start cost.
async function renderPdfBuffer(html) {
  // @sparticuz/chromium only extracts its bundled shared libraries (libnss3 etc.)
  // and sets LD_LIBRARY_PATH when it believes it is inside AWS Lambda. Vercel's
  // runtime hides those env vars — spoof them BEFORE importing the package.
  if (!process.env.AWS_EXECUTION_ENV) process.env.AWS_EXECUTION_ENV = 'AWS_Lambda_nodejs22.x';
  if (!process.env.AWS_LAMBDA_JS_RUNTIME) process.env.AWS_LAMBDA_JS_RUNTIME = 'nodejs22.x';
  if (!process.env.AWS_LAMBDA_FUNCTION_NAME) process.env.AWS_LAMBDA_FUNCTION_NAME = 'vercel-fn';
  const [{ default: chromium }, { default: puppeteer }] = await Promise.all([
    import('@sparticuz/chromium'),
    import('puppeteer-core')
  ]);
  const browser = await puppeteer.launch({
    args: chromium.args,
    executablePath: await chromium.executablePath(),
    headless: true
  });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: 20000 });
    return Buffer.from(await page.pdf({ format: 'letter', printBackground: true, margin: { top: '0.3in', bottom: '0.3in', left: '0.3in', right: '0.3in' } }));
  } finally {
    await browser.close().catch(() => {});
  }
}

// ---------- Slack bot (DM per rep) ----------
// Env: SLACK_BOT_TOKEN (xoxb-, scopes: chat:write, im:write, users:read, users:read.email)
//      SLACK_TEST_EMAIL (optional) — when set, EVERY DM is rerouted to this user with a [TEST] prefix
async function slackApi(method, payload) {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) throw new Error('SLACK_BOT_TOKEN not set');
  // Slack read/lookup methods (users.lookupByEmail etc.) reject JSON bodies —
  // form-encoding works for every method we use.
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(payload || {})) form.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  const r = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString()
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`Slack ${method}: ${j.error}`);
  return j;
}
// Slack treats & < > as control characters in message text — an unescaped "<"
// in a hook (e.g. "<$1M") swallows everything until the next ">". Escape all
// DYNAMIC content; our own <@mentions> and <url|links> stay intact.
function slackEsc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Slack chat.postMessage behaves badly past ~4,000 chars. Split a long message
// into chunks that each stay well under the limit, preserving whole lines.
function slackChunks(header, lines, footer, maxLen = 3200) {
  const chunks = [];
  let cur = header;
  for (const ln of lines) {
    if ((cur + '\n' + ln).length > maxLen && cur.trim()) { chunks.push(cur); cur = ln; }
    else cur = cur ? cur + '\n' + ln : ln;
  }
  if ((cur + footer).length > maxLen && cur.trim()) { chunks.push(cur); cur = ''; }
  cur = cur ? cur + footer : footer.trim();
  if (cur.trim()) chunks.push(cur);
  return chunks;
}

// One entry per dossier PDF for the n8n mirror webhook (Drive copy + HubSpot
// company attachment). Carries the HubSpot company id matched during
// generation so n8n does not have to re-match by name.
function pdfEntry(d, url, week) {
  const said = (d.dossier?.what_they_said || [])[0] || null;
  return {
    school: d.school_name,
    url,
    week: week || null,
    prepared_for: d.prepared_for || null,
    buyer_id: d.buyerId || null,
    hubspot_company_id: d._hs_company_id || null,
    hubspot_company_name: d._hs_matched || null,
    state: d.state_used || null,
    confidence: d.confidence || null,
    quote: said ? { text: said.quote || null, source: said.source || null, date: said.date || null } : null,
    summary: String(d.dossier?.banner_text || '').replace(/<[^>]+>/g, '').slice(0, 500) || null
  };
}

async function slackDmByEmail(email, text) {
  const testEmail = process.env.SLACK_TEST_EMAIL;
  const target = testEmail || email;
  const prefix = testEmail && testEmail !== email ? `🧪 *[TEST — would go to ${email}]*\n` : '';
  const u = await slackApi('users.lookupByEmail', { email: target });
  const conv = await slackApi('conversations.open', { users: u.user.id });
  await slackApi('chat.postMessage', { channel: conv.channel.id, text: prefix + text, unfurl_links: false });
}

// Territory fallback (DegreeSight Sales Territory Map — July 2026).
// Used when a school has NO owner in HubSpot: assign by state.
// Cody Bennett owns no states by design.
const STATE_TO_REP = {
  // Michael Cronin — Northeast + Southeast (blue)
  AL: 'Michael Cronin', FL: 'Michael Cronin', GA: 'Michael Cronin', KY: 'Michael Cronin',
  ME: 'Michael Cronin', NY: 'Michael Cronin', NC: 'Michael Cronin', OH: 'Michael Cronin',
  PA: 'Michael Cronin', VA: 'Michael Cronin', WV: 'Michael Cronin', CT: 'Michael Cronin',
  DE: 'Michael Cronin', DC: 'Michael Cronin', MD: 'Michael Cronin', MA: 'Michael Cronin',
  NH: 'Michael Cronin', NJ: 'Michael Cronin', RI: 'Michael Cronin', VT: 'Michael Cronin',
  // Charles Ramos — West + Central + parts of the South (green)
  AZ: 'Charles Ramos', AR: 'Charles Ramos', CO: 'Charles Ramos', ID: 'Charles Ramos',
  KS: 'Charles Ramos', LA: 'Charles Ramos', MI: 'Charles Ramos', MS: 'Charles Ramos',
  MO: 'Charles Ramos', MT: 'Charles Ramos', NE: 'Charles Ramos', NV: 'Charles Ramos',
  NM: 'Charles Ramos', ND: 'Charles Ramos', OK: 'Charles Ramos', OR: 'Charles Ramos',
  SC: 'Charles Ramos', SD: 'Charles Ramos', TN: 'Charles Ramos', TX: 'Charles Ramos',
  UT: 'Charles Ramos', WA: 'Charles Ramos', WI: 'Charles Ramos', WY: 'Charles Ramos',
  // Jay Fedje — Upper Midwest (red)
  IL: 'Jay Fedje', IN: 'Jay Fedje', IA: 'Jay Fedje', MN: 'Jay Fedje',
  // Drew Melendres — CA + AK + HI (orange)
  CA: 'Drew Melendres', AK: 'Drew Melendres', HI: 'Drew Melendres'
};

// Full dossier generation (Starbridge + HubSpot + Claude). Shared by the
// interactive ?action=dossier route and the automatic weekly cron.
async function generateDossier(buyerId, buyerName, selection = null) {
  const hsToken = process.env.HUBSPOT_TOKEN;
  // Resolve the REAL institution name from the buyer record — signal feeds
  // often carry meeting/contract titles instead of the school name.
  let resolvedName = buyerName;
  try {
    const nameAttr = await getBuyerAttribute(buyerId, 'Name');
    const n = nameAttr?.buyerData;
    if (typeof n === 'string' && n.trim().length > 2) resolvedName = n.trim();
  } catch {}
  buyerName = resolvedName;

  const [summaryRes, signalsRes, attributesRes, hubspotRes] = await Promise.allSettled([
    getBuyerSummary(buyerId),
    listRecentBuyerSignals(buyerId, { pageSize: 15 }),
    getBuyerAttributes(buyerId),
    hsToken && buyerName ? fetchHubSpotCompanyData(hsToken, buyerName) : Promise.resolve(null)
  ]);
  const summary = summaryRes.status === 'fulfilled' ? summaryRes.value : null;
  const signals = signalsRes.status === 'fulfilled' ? signalsRes.value : [];
  const attributes = attributesRes.status === 'fulfilled' ? attributesRes.value : {};
  const hubspot = hubspotRes.status === 'fulfilled' ? hubspotRes.value : null;
  const skip = hubspot && hubspot.deal_state === 'closed_won';
  const claudePayload = {
    school_name: buyerName,
    starbridge_summary: summary,
    starbridge_attributes: attributes,
    recent_signals: (Array.isArray(signals) ? signals : (signals?.result || [])).slice(0, 10),
    // Why the weekly triage picked this account (what the institution said about transfer).
    // Lead the banner and TL;DR with this when present.
    selection: selection || null,
    hubspot: hubspot ? {
      company: hubspot.company,
      owner: hubspot.owner_name,
      destination_owner: hubspot.destination_owner,
      deal_state: hubspot.deal_state,
      contacts: hubspot.contacts.slice(0, 10),
      deals: hubspot.deals.map(d => ({ name: d.dealname, stage: d.dealstage, amount: d.amount }))
    } : null
  };
  let dossier = null, claude_error = null;
  try { dossier = await claudeDossier(claudePayload); }
  catch (e) { claude_error = e.message; }

  // Ownership: HubSpot routing first; if the school has NO owner in HubSpot,
  // fall back to the sales territory map by state. State cascade:
  // Starbridge StateCode -> Claude-inferred state -> state at end of context_line.
  // HubSpot's company state comes BEFORE the AI-inferred one: it is ground
  // truth and it keeps working when the Claude call fails (e.g. no credits).
  const stateCode =
    String(attributes?.StateCode || '').toUpperCase().trim() ||
    normalizeState(hubspot?.company?.state) ||
    String(dossier?.state || '').toUpperCase().trim() ||
    ((String(dossier?.context_line || '').match(/\b([A-Z]{2})\s*$/) || [])[1] || '');
  const territoryRep = STATE_TO_REP[stateCode] || null;
  const preparedFor = hubspot?.destination_owner || territoryRep || null;

  return {
    buyerId,
    school_name: buyerName,
    skip_recommended: skip,
    skip_reason: hubspot?.skip_reason || null,
    prepared_for: preparedFor,
    state_used: stateCode || null,
    _assigned_via: hubspot?.destination_owner ? 'hubspot' : (territoryRep ? `territory (${stateCode})` : null),
    _hs_matched: hubspot?.company?.name || null,
    _hs_company_id: hubspot?.company?.id || null,
    _hs_matched_via: hubspot?.matched_via || null,
    owner_name: hubspot?.owner_name || null,
    deal_state: hubspot?.deal_state || 'unknown',
    hubspot_contacts: hubspot?.contacts || [],
    compiled_date: new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }),
    dossier,
    claude_error,
    _sources: {
      starbridge_summary: !!summary,
      starbridge_attributes: Object.keys(attributes || {}).length > 0,
      signals_count: (Array.isArray(signals) ? signals : (signals?.result || [])).length,
      hubspot_company: !!hubspot?.company,
      hubspot_error: hubspot?._error || null
    }
  };
}

// Claude synthesis — builds the dossier copy JSON following the writing rules.
async function claudeDossier(payload) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set');
  const prompt = `You are writing a DegreeSight account dossier. DegreeSight sells AI-powered transfer credit evaluation and degree-audit for higher ed (two motions: Inbound student-facing transferability check; Insight registrar-grade automated credit evaluation). Partner references: Indiana Wesleyan, Cumberlands, Youngstown State, Roosevelt University.

WRITING RULES (hard):
- Concise, direct, plain language. NO em dashes anywhere. No corporate filler.
- Use "candidly" rather than "honestly".
- Be honest about gaps and risk. Flag hard budgets and unclear ownership.
- Inline <b>...</b> tags allowed for emphasis. Word limits below are strict.
- If DATA.selection is present, the banner and first TL;DR item must lead with what the institution itself said about transfer (DATA.selection.why_selected). Competitor conference attendance, travel, lodging or a competitor contract is context for the watch list, never evidence of buying intent. Do not write that a school is "evaluating platforms" or "signals interest" unless the signal text says so.

DATA:
${JSON.stringify(payload, null, 2)}

Return VALID JSON only:
{
  "theme": "hot" | "warm" | "neutral",
  "tag": "Signal-Driven" | "Inbound" | "Account Review",
  "context_line": "≤12 words: target type · institution type · City, ST",
  "state": "two-letter US state code of the institution. If not present in DATA, infer it from your own knowledge (e.g. resolve acronyms like VVC = Victor Valley College, CA). null ONLY if truly unknown.",
  "banner_label": "Why it's hot" | "Why it matters",
  "banner_text": "≤60 words. Lead with how it surfaced and why now. <b> allowed.",
  "tldr": ["3 items, each ≤35 words, start with <b>bolded takeaway.</b>"],
  "stats": [{"n": "value", "l": "≤8 word label", "warn": false}, "... exactly 4"],
  "stack": [{"label": "System category", "value": "Product name", "ok": true}, "... up to 4; ok=true when it is in DegreeSight connector set (Banner, Colleague, PeopleSoft, Workday, Slate, TargetX, Salesforce, DegreeWorks, uAchieve, Canvas, D2L, Blackboard, Moodle)"],
  "stack_matters": "≤55 words starting with <b>Why it matters:</b>",
  "people": [{"name": "", "badge": "Best entry|Verify title|Champion", "badge_type": "owner|stale|neutral", "role": "", "note": "≤25 words", "contact": "email"}, "... up to 2, ONLY from real HubSpot contacts provided"],
  "provenance_chips": [{"src": "Starbridge", "detail": "≤6 words"}, {"src": "HubSpot", "detail": "≤6 words"}],
  "provenance_point": "≤45 words starting with <b>The point of the integration:</b>",
  "fit": ["3 items ≤35 words each, start with <b>bold claim.</b> Why they would want DegreeSight."],
  "watch": ["3-4 items ≤30 words each, start with <b>Bolded risk.</b> Budget, ownership, timing, competitors."],
  "bring": ["3 items ≤25 words each, start with <b>Bolded item.</b> What to bring to the first call."],
  "pull_highlight": "2-4 word teal phrase",
  "pull_body": "≤55 words closing strategic framing",
  "sources_footer": "Sources: Starbridge, HubSpot. Figures Starbridge/IPEDS-derived; confirm in conversation."
}`;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 3000, messages: [{ role: 'user', content: prompt }] })
  });
  if (!r.ok) throw new Error(`Claude ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  const txt = (j.content?.[0]?.text || '').replace(/^```(?:json)?\s*/gim, '').replace(/\s*```\s*$/gim, '');
  const s = txt.indexOf('{'), e2 = txt.lastIndexOf('}');
  if (s < 0 || e2 <= s) throw new Error('Claude did not return JSON');
  let jsonStr = txt.slice(s, e2 + 1).replace(/,(\s*[\}\]])/g, '$1');
  return JSON.parse(jsonStr);
}

// ---------- Weekly plan triage (Claude reads the signals before we rank) ----------
// The mechanical ranker treated every Purchase/Meeting row as equal "strong
// intent", so a hotel invoice for a competitor's summit scored like an RFP and
// a buyer with three expense lines for one trip outranked a board minute that
// explicitly said "we need to grow transfer". This step asks Claude to read
// each signal and grade how directly the institution states a transfer need.
//
// relevance scale (per signal):
//   3 = institution explicitly says it needs/wants to increase transfer
//       enrollment, fix credit evaluation / articulation / transfer advising,
//       or has a committed step (report, task force, budget, RFP, pilot).
//   2 = transfer is named as a priority or problem, but no stated action.
//   1 = tangential (generic enrollment talk, a competitor product mention,
//       competitor conference travel, lodging, registration, agency fees).
//   0 = noise / unrelated.
const SIGNAL_SKIP_KEYS = /(^|_)(id|ids|url|urls|uri|href|logo|image|avatar|slug|hash|token|key)s?$/i;
function compactSignalRow(row) {
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(row || {})) {
    if (n >= 14) break;
    if (SIGNAL_SKIP_KEYS.test(k)) continue;
    if (v == null || v === '') continue;
    if (typeof v === 'string') { out[k] = v.length > 400 ? v.slice(0, 400) + '…' : v; n++; }
    else if (typeof v === 'number' || typeof v === 'boolean') { out[k] = v; n++; }
    else if (Array.isArray(v) && v.length && v.every(x => typeof x === 'string')) { out[k] = v.slice(0, 6).join('; ').slice(0, 400); n++; }
  }
  return out;
}

// Chunks run in parallel with a time limit each: one after the other they passed the
// function limit, the plan was never saved, and every ping started again from zero.
// Buyers in a failed chunk are returned in failed_ids, so they are not dropped as "no need stated".
const TRIAGE_CHUNK = 15;
const TRIAGE_PARALLEL = 8;
const TRIAGE_TIMEOUT_MS = 45000;
async function triageWeeklySignals(buyers) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set');
  const chunks = [];
  for (let i = 0; i < buyers.length; i += TRIAGE_CHUNK) chunks.push(buyers.slice(i, i + TRIAGE_CHUNK));
  const graded = {};
  const failed_ids = new Set();
  const errors = [];
  let next = 0;
  const worker = async () => {
    while (next < chunks.length) {
      const group = chunks[next++];
      try {
        Object.assign(graded, await triageChunk(apiKey, group));
        for (const b of group) if (!graded[String(b.buyerId)]) failed_ids.add(String(b.buyerId));
      } catch (e) {
        errors.push(e.message);
        for (const b of group) failed_ids.add(String(b.buyerId));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TRIAGE_PARALLEL, chunks.length) }, worker));
  if (chunks.length && errors.length === chunks.length) throw new Error(errors[0]);
  if (errors.length) console.error('[weekly triage] chunks failed', `${errors.length}/${chunks.length}`, errors[0]);
  return { graded, failed_ids };
}

async function triageChunk(apiKey, buyers) {
    const chunk = buyers.map(b => ({
      buyerId: String(b.buyerId),
      institution: b.name,
      signals: b.signals.slice(0, 8).map((s, idx) => ({ i: idx, type: s.type, bridge: s.bridge, ...compactSignalRow(s.row) }))
    }));
    const prompt = `You triage weekly sales signals for DegreeSight, which sells AI-powered transfer credit evaluation and degree audit to colleges and universities. The sales team wants dossiers on institutions that are SAYING, in their own meeting minutes, board materials, plans or RFPs, that they need to grow transfer enrollment or fix how they evaluate transfer credit, articulate courses, or advise transfer students. An institution stating that need is worth more than an institution that merely bought something, even if it is not shopping for a tool yet.

Grade EVERY signal for EVERY institution below.

relevance (integer):
3 = the institution explicitly states a need or goal to increase transfer enrollment, improve transfer credit evaluation / articulation / transfer advising, or names a committed step (report due, task force, dedicated staff, budget line, RFP/RFI, pilot, policy with a deadline).
2 = transfer enrollment or transfer credit is named as a priority, concern or discussion topic, but no stated action or goal.
1 = tangential: generic enrollment or retention talk, a competitor product mentioned in passing, attendance at a competitor's conference, travel, lodging, registration or agency fees, routine purchases.
0 = unrelated or noise.

Hard rules:
- Expense and travel line items (hotel, lodging, airfare, agency fee, registration, per diem, Uber, parking) are NEVER above 1, no matter which vendor or conference they mention. Attending a Stellic or CollegeSource event tells us the competitor is present; it does not tell us the school wants to buy anything. Set noise:"competitor_expense" on those.
- Several expense lines for the same trip count as ONE weak signal, not several.
- A renewal or existing contract with a competitor is relevance 1 (useful context, not intent).
- Do not infer intent that is not in the text. If a signal only has a title and that title is an expense description, grade it by the title.
- If the signal carries a Starbridge match score or match reasoning, use it as evidence but apply this scale.

Return VALID JSON only, no prose:
{"buyers": {"<buyerId>": {"signals": [{"i": 0, "relevance": 0, "noise": null | "competitor_expense" | "unrelated"}], "max_relevance": 0, "verdict": "pursue" | "context_only" | "drop", "reason": "≤30 words, plain language, quote or paraphrase what the institution actually said. No em dashes."}}}

DATA:
${JSON.stringify(chunk)}`;
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(TRIAGE_TIMEOUT_MS),
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 6000, messages: [{ role: 'user', content: prompt }] })
    });
    if (!r.ok) throw new Error(`Claude triage ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    const txt = (j.content?.[0]?.text || '').replace(/^```(?:json)?\s*/gim, '').replace(/\s*```\s*$/gim, '');
    const s = txt.indexOf('{'), e2 = txt.lastIndexOf('}');
    if (s < 0 || e2 <= s) throw new Error('Claude triage did not return JSON');
    const parsed = JSON.parse(txt.slice(s, e2 + 1).replace(/,(\s*[\}\]])/g, '$1'));
    return parsed.buyers || {};
}

export default async function handler(req, res) {
  const token = process.env.DASHBOARD_TOKEN;
  if (!token) return res.status(500).json({ error: 'DASHBOARD_TOKEN not set' });
  const cookies = req.headers.cookie || '';
  const m = cookies.match(/(?:^|;\s*)auth=([^;]+)/);
  let user = m ? await verifyAuthCookie(m[1], token) : null;
  // Cron / self-chained invocations authenticate with CRON_SECRET instead of a cookie
  // (Vercel Cron sends "Authorization: Bearer $CRON_SECRET" automatically when the env is set).
  const cronSecret = process.env.CRON_SECRET;
  const authHdr = req.headers.authorization || '';
  const urlSecret = new URL(req.url, 'http://x').searchParams.get('secret');
  // Chain secret derived from DASHBOARD_TOKEN — no extra env needed for the
  // self-chained invocations of the weekly pipeline.
  const chainSecret = crypto.createHmac('sha256', token).update('weekly-chain').digest('hex');
  const isCron =
    (!!cronSecret && (authHdr === `Bearer ${cronSecret}` || urlSecret === cronSecret)) ||
    urlSecret === chainSecret ||
    // x-vercel-cron-schedule is an ordinary request header that any caller can
    // send, so it only counts while CRON_SECRET is not configured. Once the env
    // is set, Vercel Cron sends the Bearer secret and that alone is accepted.
    (!cronSecret && !!req.headers['x-vercel-cron-schedule']);
  if (!user && isCron) user = { email: 'cron@degreesight.com', role: 'system' };
  if (!user) return res.status(401).json({ error: 'Not authenticated' });

  const url = new URL(req.url, `http://${req.headers.host || 'x'}`);
  let action = url.searchParams.get('action') || 'signals';
  let cronSubOverride = null;
  // Vercel Cron cannot carry query params in the path — it hits /api/starbridge
  // bare, authenticated with CRON_SECRET and tagged with x-vercel-cron-schedule.
  // Route those invocations straight into the weekly pipeline.
  if (!url.searchParams.get('action') && isCron) {
    action = 'weekly';
    cronSubOverride = 'cron';
  }

  try {
    // ===== SEARCH =====
    if (action === 'search') {
      const q = url.searchParams.get('q');
      const state = url.searchParams.get('state') || undefined;
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '15', 10), 50);
      if (!q || q.trim().length < 2) {
        return res.status(400).json({ error: 'q (search term) required, min 2 chars' });
      }
      const data = await searchBuyers(q.trim(), { stateCode: state, limit });
      return res.status(200).json(data);
    }

    // ===== BUYER SUMMARY =====
    if (action === 'summary') {
      const buyerId = url.searchParams.get('buyerId');
      if (!buyerId) return res.status(400).json({ error: 'buyerId required' });

      // Always fetch attributes in parallel — they work for any buyer
      const [summaryRes, signalsRes, attributesRes] = await Promise.allSettled([
        getBuyerSummary(buyerId),
        listRecentBuyerSignals(buyerId, { pageSize: 20 }),
        getBuyerAttributes(buyerId)
      ]);

      let summary = null, summary_error = null;
      if (summaryRes.status === 'fulfilled') summary = summaryRes.value;
      else {
        const err = summaryRes.reason;
        if (err.status === 404) summary_error = 'no_summary_yet';
        else summary_error = err.message;
      }
      let signals = [], signals_error = null;
      if (signalsRes.status === 'fulfilled') signals = signalsRes.value;
      else signals_error = signalsRes.reason.message;

      const attributes = attributesRes.status === 'fulfilled' ? attributesRes.value : {};

      return res.status(200).json({ buyerId, summary, summary_error, signals, signals_error, attributes });
    }

    // ===== DOSSIER: full account dossier (Starbridge + HubSpot + Claude) =====
    if (action === 'dossier') {
      const buyerId = url.searchParams.get('buyerId');
      const buyerName = url.searchParams.get('buyerName') || '';
      if (!buyerId) return res.status(400).json({ error: 'buyerId required' });
      return res.status(200).json(await generateDossier(buyerId, buyerName));
    }

    // ===== LEAD DOSSIER: resolve a HubSpot company name → Starbridge buyer → dossier =====
    if (action === 'lead_dossier') {
      const company = (url.searchParams.get('company') || '').trim();
      if (company.length < 2) return res.status(400).json({ error: 'company required' });
      let buyers;
      try { buyers = await searchBuyers(company, { limit: 5 }); }
      catch (e) { return res.status(502).json({ error: `Starbridge search failed: ${e.message}` }); }
      const list = Array.isArray(buyers) ? buyers : (buyers?.result || buyers?.buyers || []);
      const match = list[0];
      if (!match) return res.status(404).json({ error: 'no_starbridge_match', company });
      const buyerId = match.id || match.buyerId;
      const buyerName = match.name || match.buyerName || company;
      const d = await generateDossier(buyerId, buyerName);
      d._matched_buyer = { id: buyerId, name: buyerName, searched: company };
      return res.status(200).json(d);
    }

    // ===== DRAFT EMAIL: Claude writes a personalized outreach draft for a lead =====
    if (action === 'draft_email') {
      const apiKey = process.env.ANTHROPIC_API_KEY;
      if (!apiKey) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not set' });
      const lead = {
        name: url.searchParams.get('name') || '',
        email: url.searchParams.get('email') || '',
        title: url.searchParams.get('title') || '',
        company: url.searchParams.get('company') || '',
        score: url.searchParams.get('score') || '',
        tier: url.searchParams.get('tier') || '',
        stage: url.searchParams.get('stage') || ''
      };
      const repName = url.searchParams.get('rep') || 'the DegreeSight team';
      // Light company context from Starbridge (best effort, never blocks the draft)
      let sbContext = null;
      if (lead.company && lead.company.length > 2) {
        try {
          const buyers = await searchBuyers(lead.company, { limit: 1 });
          const list = Array.isArray(buyers) ? buyers : (buyers?.result || buyers?.buyers || []);
          if (list[0]) {
            const [sum, sigs] = await Promise.allSettled([
              getBuyerSummary(list[0].id || list[0].buyerId),
              listRecentBuyerSignals(list[0].id || list[0].buyerId, { pageSize: 5 })
            ]);
            sbContext = {
              summary: sum.status === 'fulfilled' ? sum.value : null,
              recent_signals: sigs.status === 'fulfilled' ? (Array.isArray(sigs.value) ? sigs.value : (sigs.value?.result || [])).slice(0, 5) : []
            };
          }
        } catch {}
      }
      const prompt = `You write a first-touch sales email for ${repName}, a DegreeSight sales rep. DegreeSight sells AI-powered transfer credit evaluation and degree-audit for higher ed (Inbound student-facing transferability check; Insight registrar-grade automated credit evaluation). Partner references: Indiana Wesleyan, Cumberlands, Youngstown State, Roosevelt University.

WRITING RULES (hard):
- Plain text only, NO html, NO markdown. NO em dashes. Use "candidly" rather than "honestly".
- Short: subject ≤9 words; body ≤130 words, 3 short paragraphs max, one clear ask (15-min call).
- Personal and specific to the lead and their institution. No corporate filler, no "I hope this finds you well".
- If signals show a concrete trigger (RFP, new hire, initiative), lead with it. If context is thin, be candid and lead with the transfer-credit pain.
- Sign off with just the rep first name.

LEAD: ${JSON.stringify(lead)}
COMPANY CONTEXT (Starbridge): ${JSON.stringify(sbContext) || 'none'}

Return VALID JSON only: {"subject": "...", "body": "..."}`;
      const r2 = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 700, messages: [{ role: 'user', content: prompt }] })
      });
      if (!r2.ok) return res.status(502).json({ error: `Claude ${r2.status}: ${(await r2.text()).slice(0, 200)}` });
      const j2 = await r2.json();
      const txt = (j2.content?.[0]?.text || '').replace(/^```(?:json)?\s*/gim, '').replace(/\s*```\s*$/gim, '');
      const s2 = txt.indexOf('{'), e2 = txt.lastIndexOf('}');
      let draft;
      try { draft = JSON.parse(txt.slice(s2, e2 + 1).replace(/,(\s*[\}\]])/g, '$1')); }
      catch { return res.status(502).json({ error: 'Claude did not return valid JSON' }); }
      return res.status(200).json({ to: lead.email, subject: draft.subject || '', body: draft.body || '', _sb_context: !!sbContext });
    }

    // ===== WEEKLY: weekly dossier batch + per-rep digests (saved to Confluence) =====
    if (action === 'weekly') {
      const sub = cronSubOverride || url.searchParams.get('sub') || 'plan';
      // Reps in the weekly loop. Cody intentionally excluded (routing rules: his
      // net-new accounts flow to Charles).
      const WEEKLY_REPS = [
        { name: 'Jay Fedje',      ownerId: '118972528', email: 'jay.fedje@degreesight.com',      slackId: 'U07CFP17GBU' },
        { name: 'Michael Cronin', ownerId: '84179396',  email: 'michael.cronin@degreesight.com', slackId: 'U09N2L50Y3H' },
        { name: 'Charles Ramos',  ownerId: '90988586',  email: 'charles.ramos@degreesight.com',  slackId: 'U0B137XJ3PW' },
        { name: 'Drew Melendres', ownerId: '30458491',  email: 'drew.melendres@degreesight.com', slackId: 'UQ9KS9JLV' }
      ];
      const now = new Date();
      const wk = (() => { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); })();
      const week = url.searchParams.get('week') || wk;
      // Storage: Google Drive (inlined client above). Week folder "Week of YYYY-MM-DD"
      // inside DRIVE_FOLDER_ID; bundle.json + one PDF per dossier.
      const WEEK_FOLDER = w => `Week of ${w}`;

      // Local helpers shared by the interactive subs AND the automatic cron
      const runPlan = async () => {
        // Candidate pool. Meeting minutes are pulled over 30 days sorted by
        // date: Starbridge dates a minute by when it was POSTED by the school,
        // and often ingests it weeks later, so a 7-day window silently dropped
        // the board/senate minutes that matter most. The 90-day dedupe below
        // keeps a wider window from re-surfacing accounts we already covered.
        const [hot, rfp, purchase, meeting, meetingRecent] = await Promise.all([
          listTopRecentSignals({ pageSize: 100, sort: 'Hotness', relativeDatePeriodFrom: 'LastSevenDays' }),
          listTopRecentSignals({ pageSize: 50,  filterType: ['RFP'],      relativeDatePeriodFrom: 'LastThirtyDays' }).catch(() => ({ result: [] })),
          listTopRecentSignals({ pageSize: 50,  filterType: ['Purchase'], relativeDatePeriodFrom: 'LastSevenDays' }).catch(() => ({ result: [] })),
          listTopRecentSignals({ pageSize: 100, filterType: ['Meeting'],  sort: 'Date',    relativeDatePeriodFrom: 'LastThirtyDays' }).catch(() => ({ result: [] })),
          listTopRecentSignals({ pageSize: 100, filterType: ['Meeting'],  sort: 'Hotness', relativeDatePeriodFrom: 'LastThirtyDays' }).catch(() => ({ result: [] }))
        ]);
        const all = [...(hot.result || []), ...(rfp.result || []), ...(purchase.result || []), ...(meeting.result || []), ...(meetingRecent.result || [])];
        const byBuyer = {};
        const seenSignal = new Set(); // dedupe the same signal appearing in two fetches
        for (const s of all) {
          const bid = s.row?.buyerId;
          if (!bid) continue;
          const sigKey = `${bid}|${s.bridge?.name || ''}|${s.row?.name || ''}`;
          if (seenSignal.has(sigKey)) continue;
          seenSignal.add(sigKey);
          const type = s.bridge?.filterType || null;
          if (!byBuyer[bid]) byBuyer[bid] = { buyerId: bid, name: s.row?.buyerName || s.row?.name || '', signal_count: 0, intent_score: 0, strong_signals: 0, top_signal: null, signals: [] };
          byBuyer[bid].signal_count++;
          byBuyer[bid].signals.push({ type, name: s.row?.name || null, bridge: s.bridge?.name || null, row: s.row || {} });
          if (!byBuyer[bid].name && s.row?.name) byBuyer[bid].name = s.row.name;
        }

        // Claude reads every signal and grades how directly the institution
        // states a transfer need (see triageWeeklySignals). Ranking is then
        // driven by that grade, not by signal type or line-item count.
        //   relevance 3 -> 4 pts (strong), RFP -> 4 pts (strong, always)
        //   relevance 2 -> 2 pts, relevance 1 -> 1 pt (expense/travel lines
        //   from a competitor event are capped at 1 pt per buyer in total),
        //   relevance 0 -> 0.
        // Buyers whose best signal is 0 or 1 are dropped from the top list.
        let triage = {};
        let triage_error = null;
        let triageFailed = new Set();
        try { const t0 = await triageWeeklySignals(Object.values(byBuyer)); triage = t0.graded; triageFailed = t0.failed_ids; }
        catch (e) { triage_error = e.message; console.error('[weekly triage]', e.message); }
        const LEGACY_STRONG = new Set(['RFP', 'Purchase', 'Meeting']);
        for (const b of Object.values(byBuyer)) {
          const tr = triage[String(b.buyerId)];
          let expensePts = 0;
          let best = null; let bestRel = -1;
          for (let i = 0; i < b.signals.length; i++) {
            const sig = b.signals[i];
            const g = tr?.signals?.find(x => x.i === i) || null;
            const isRfp = sig.type === 'RFP';
            let rel = g ? Math.max(0, Math.min(3, Number(g.relevance) || 0)) : (tr ? 0 : (LEGACY_STRONG.has(sig.type) ? 2 : 1));
            if (isRfp) rel = 3;
            sig.relevance = rel; sig.noise = g?.noise || null;
            let pts = rel === 3 ? 4 : rel === 2 ? 2 : rel === 1 ? 1 : 0;
            if (rel <= 1 && (sig.noise === 'competitor_expense' || sig.type === 'Purchase')) {
              // all expense lines of one buyer together are worth at most 1 point
              const room = Math.max(0, 1 - expensePts);
              pts = Math.min(pts, room); expensePts += pts;
            }
            b.intent_score += pts;
            if (rel === 3) b.strong_signals++;
            if (rel > bestRel) { bestRel = rel; best = sig; }
          }
          b.max_relevance = Math.max(0, bestRel);
          b.triage_verdict = tr?.verdict || (triage_error || triageFailed.has(String(b.buyerId)) ? 'untriaged' : 'drop');
          b.triage_reason = tr?.reason || null;
          b.top_signal = best ? { type: best.type, name: best.name, bridge: best.bridge, relevance: best.relevance } : null;
          // keep the plan payload small: drop raw rows, keep graded summaries
          b.signals = b.signals.map(s2 => ({ type: s2.type, name: s2.name, bridge: s2.bridge, relevance: s2.relevance, noise: s2.noise }));
        }
        // 90-day dedupe: accounts already dossiered in a recent weekly bundle
        // are skipped and reported in the Notes line of the channel message.
        const recentlyDossiered = new Map(); // buyerId/school → week
        try {
          const cutoff = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
          const { blobs } = await blobListRaw({ prefix: 'weekly/', limit: 500 });
          const bundlePaths = blobs
            .filter(b => b.pathname.endsWith('/bundle.json'))
            .map(b => ({ path: b.pathname, wk: b.pathname.split('/')[1] }))
            .filter(b => b.wk >= cutoff && b.wk !== week);
          for (const bp of bundlePaths.slice(0, 14)) {
            const old = await blobReadJson(bp.path);
            for (const od of (old?.dossiers || [])) {
              if (od.buyerId) recentlyDossiered.set(String(od.buyerId), bp.wk);
              if (od.school_name) recentlyDossiered.set(od.school_name.toLowerCase(), bp.wk);
            }
          }
        } catch (e) { console.error('[weekly dedupe]', e.message); }

        const TOP_N = Math.max(1, Math.min(25, parseInt(process.env.WEEKLY_TOP_N || '10', 10) || 10));
        // Rank: best single signal first (a school that SAYS it needs transfer
        // help beats a school with many weak signals), then total points.
        const ranked = Object.values(byBuyer)
          .sort((a, b) => b.max_relevance - a.max_relevance || b.intent_score - a.intent_score || b.signal_count - a.signal_count);
        const targets = [];
        const skipped_recent = [];
        const dropped_low = [];
        for (const t of ranked) {
          const hit = recentlyDossiered.get(String(t.buyerId)) || recentlyDossiered.get((t.name || '').toLowerCase());
          if (hit) { if (skipped_recent.length < 12) skipped_recent.push(t.name || String(t.buyerId)); continue; }
          // Only institutions that at least name transfer as a priority make the
          // list. Expense/travel/competitor-event-only buyers are dropped even
          // if that leaves fewer than TOP_N rows: a short honest list beats padding.
          if (t.max_relevance < 2 && t.triage_verdict !== 'untriaged') { if (dropped_low.length < 20) dropped_low.push(t.name || String(t.buyerId)); continue; }
          targets.push(t);
          if (targets.length >= TOP_N) break;
        }
        const rfp_count = (rfp.result || []).length;
        return { week, targets, skipped_recent, dropped_low, triage_error, rfp_count, total_signals: all.length, buyers_considered: Object.keys(byBuyer).length };
      };

      const runDigests = async (dossierSummaries) => {
        const hsToken = process.env.HUBSPOT_TOKEN;
        const apiKey = process.env.ANTHROPIC_API_KEY;
        if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set');
        const weekStartISO = `${week}T00:00:00Z`;
        const digests = {};
        for (const rep of WEEKLY_REPS) {
          // Deals that moved this week for this rep
          let movedDeals = [];
          if (hsToken) {
            try {
              const dr = await hsSearch(hsToken, 'deals', {
                filterGroups: [{ filters: [
                  { propertyName: 'hubspot_owner_id', operator: 'EQ', value: rep.ownerId },
                  { propertyName: 'hs_lastmodifieddate', operator: 'BETWEEN', value: weekStartISO, highValue: new Date().toISOString() }
                ] }],
                properties: ['dealname', 'dealstage', 'amount', 'closedate'],
                sorts: [{ propertyName: 'amount', direction: 'DESCENDING' }], limit: 15
              });
              movedDeals = (dr.results || []).map(x => x.properties);
            } catch (e) { /* digest still works without deals */ }
          }
          const repDossiers = dossierSummaries.filter(d2 => (d2.prepared_for || '') === rep.name);
          const prompt = `You write a short Monday digest for a DegreeSight sales rep. Concise, direct, plain language. NO em dashes. Use "candidly" rather than "honestly". Be honest about gaps.

REP: ${rep.name}
WEEK OF: ${week}
NEW ACCOUNT DOSSIERS PREPARED FOR THIS REP THIS WEEK: ${JSON.stringify(repDossiers)}
THEIR DEALS WITH ACTIVITY THIS WEEK: ${JSON.stringify(movedDeals)}

Return VALID JSON only:
{
  "headline": "≤14 words, the single most important thing for ${rep.name} this week",
  "bullets": ["3-5 items, each ≤30 words, start with <b>bolded action or fact.</b> Reference the dossiers and deals above by name. If there is nothing for a category, say so candidly."],
  "focus_account": "school name from the dossiers most worth their first hour, or null"
}`;
          try {
            const r2 = await fetch('https://api.anthropic.com/v1/messages', {
              method: 'POST',
              headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
              body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 900, messages: [{ role: 'user', content: prompt }] })
            });
            if (!r2.ok) throw new Error(`Claude ${r2.status}`);
            const j2 = await r2.json();
            const txt = (j2.content?.[0]?.text || '').replace(/^```(?:json)?\s*/gim, '').replace(/\s*```\s*$/gim, '');
            const s2 = txt.indexOf('{'), e3 = txt.lastIndexOf('}');
            digests[rep.name] = JSON.parse(txt.slice(s2, e3 + 1).replace(/,(\s*[\}\]])/g, '$1'));
          } catch (e) {
            digests[rep.name] = { headline: 'Digest unavailable', bullets: [`Claude error: ${e.message}`], focus_account: null, _error: true };
          }
          digests[rep.name].moved_deals = movedDeals.length;
          digests[rep.name].dossier_count = repDossiers.length;
        }
        return digests;
      };

      // --- plan: pick this week's top 25 targets (strong intent 3x) ---
      if (sub === 'plan') {
        return res.status(200).json(await runPlan());
      }

      // --- digests: one Claude digest per rep (minus Cody) ---
      if (sub === 'digests') {
        const body = req.body || {};
        const digests = await runDigests(Array.isArray(body.dossiers) ? body.dossiers : []);
        return res.status(200).json({ week, digests });
      }

      // --- save: persist the weekly bundle (JSON) to Blob ---
      if (sub === 'save') {
        const bundle = req.body || {};
        if (!bundle.week) bundle.week = week;
        bundle.saved_at = new Date().toISOString();
        bundle.saved_by = user.email;
        await blobPut(`weekly/${bundle.week}/bundle.json`, Buffer.from(JSON.stringify(bundle)), 'application/json');
        return res.status(200).json({ ok: true, week: bundle.week, folder_url: DRIVE_FOLDER_LINK });
      }

      // --- pdf: store one dossier PDF (base64) in Blob ---
      if (sub === 'pdf') {
        const b = req.body || {};
        if (!b.pdf_base64 || !b.school_name) return res.status(400).json({ error: 'school_name and pdf_base64 required' });
        const w2 = b.week || week;
        const safeName = String(b.school_name).replace(/[\\/:*?"<>|#]/g, '-').slice(0, 120);
        const buf = Buffer.from(b.pdf_base64, 'base64');
        if (buf.length > 4 * 1024 * 1024) return res.status(413).json({ error: 'PDF too large (>4MB)' });
        const up = await blobPut(`weekly/${w2}/pdf/${safeName}.pdf`, buf, 'application/pdf');
        return res.status(200).json({ ok: true, url: up.url });
      }

      // --- list: saved weeks (Blob bundles) ---
      if (sub === 'list') {
        const { blobs } = await blobListRaw({ prefix: 'weekly/', limit: 500 });
        const weeks = blobs
          .filter(b => b.pathname.endsWith('/bundle.json'))
          .map(b => ({ week: b.pathname.split('/')[1], updated_at: b.uploadedAt, folder_url: DRIVE_FOLDER_LINK }))
          .sort((a, b) => b.week.localeCompare(a.week));
        return res.status(200).json({ weeks });
      }

      // --- get: load one saved week's bundle.json ---
      if (sub === 'get') {
        const bundle = await blobReadJson(`weekly/${week}/bundle.json`);
        if (!bundle) return res.status(404).json({ error: `No saved bundle for week ${week}` });
        return res.status(200).json({ week, bundle, folder_url: DRIVE_FOLDER_LINK });
      }

      // --- notify: Slack webhook to the team (reps minus Cody) ---
      if (sub === 'notify') {
        const hook = process.env.SLACK_WEBHOOK_URL;
        if (!hook) return res.status(400).json({ error: 'SLACK_WEBHOOK_URL not set. Create an incoming webhook in Slack and add it as a Vercel env var.' });
        const b = req.body || {};
        const names = WEEKLY_REPS.map(r3 => r3.name).join(', ');
        const dashUrl = `https://${req.headers.host}/sales.html`;
        const text = `📂 *Weekly dossiers are ready* (week of ${b.week || week})\n` +
          `${b.dossier_count ?? '?'} account dossier${(b.dossier_count || 0) === 1 ? '' : 's'} + personal digests for: ${names}\n` +
          `Open the *Dossier → Weekly* tab: ${dashUrl}` +
          (b.folder_url ? `\nPDFs on Drive: ${b.folder_url}` : '');
        const r4 = await fetch(hook, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text })
        });
        if (!r4.ok) return res.status(500).json({ error: `Slack webhook ${r4.status}: ${(await r4.text()).slice(0, 200)}` });
        return res.status(200).json({ ok: true });
      }

      // --- drive_check: diagnose service-account identity + folder access ---
      if (sub === 'drive_check') {
        const out = {
          sa_email_env: (process.env.GOOGLE_SA_EMAIL || '').trim() || null,
          folder_id_env: (process.env.DRIVE_FOLDER_ID || '').trim() || null,
          key_present: !!process.env.GOOGLE_SA_PRIVATE_KEY
        };
        try {
          const r5 = await driveFetch('/about?fields=user');
          out.token_identity = (await r5.json()).user?.emailAddress || null;
        } catch (e) { out.token_error = e.message.slice(0, 300); }
        try {
          const r6 = await driveFetch(`/files/${rootFolderId()}?fields=id,name,owners(emailAddress),capabilities(canAddChildren)&supportsAllDrives=true`);
          out.folder = await r6.json();
        } catch (e) { out.folder_error = e.message.slice(0, 300); }
        return res.status(200).json(out);
      }

      // --- cron: fully automatic pipeline, self-chained to fit the 60s limit ---
      // Each invocation does ONE unit of work (1 dossier+PDF, or digests, or save,
      // or notify). The full state travels IN THE BODY of the next chained POST
      // (no mid-chain storage reads → no cache races); a snapshot is written to
      // Blob after every link so cron_status can report progress. Kicked off
      // weekly by Vercel Cron (CRON_SECRET auth), which sends a bare GET.
      if (sub === 'cron') {
        let state = (req.method === 'POST' && req.body && req.body.week) ? req.body : null;
        let freshPlan = false;
        if (!state) {
          // Fresh start (Vercel Cron or manual GET). If this week already
          // finished, don't re-run — return done (idempotent Mondays).
          if (url.searchParams.get('restart') !== '1') {
            const existing = await blobReadJson(`weekly/${week}/state.json`);
            if (existing && existing.phase === 'done') {
              return res.status(200).json({ ok: true, phase: 'done', week, finished_at: existing.finished_at });
            }
            if (existing && existing.phase && existing.phase !== 'done') {
              // Stall guard: only resume if the chain looks DEAD (no snapshot
              // update in 150s). A healthy chain updates every ~30s — this makes
              // periodic watchdog pings safe (no parallel forks).
              const ageMs = Date.now() - (Date.parse(existing.updated_at || existing.started_at || 0) || 0);
              if (ageMs < 150000) {
                return res.status(200).json({ ok: true, phase: existing.phase, running: true, snapshot_age_s: Math.round(ageMs / 1000), dossiers_done: (existing.dossiers || []).length });
              }
              state = existing; // resume a broken chain from the last snapshot
            }
          }
          if (!state) {
            const plan = await runPlan();
            state = { week, phase: 'dossiers', targets: plan.targets, skipped_recent: plan.skipped_recent || [], dropped_low: plan.dropped_low || [], triage_error: plan.triage_error || null, rfp_count: plan.rfp_count || 0, dossiers: [], pdfs: [], pdf_ok: 0, pdf_fail: 0, started_at: new Date().toISOString(), errors: [] };
            freshPlan = true; // hand off; heavy work starts on the next link
          }
        }
        if (state.phase === 'done') {
          return res.status(200).json({ ok: true, phase: 'done', week: state.week, finished_at: state.finished_at });
        }
        state.pdfs = state.pdfs || [];
        state.errors = state.errors || [];
        state.dossiers = state.dossiers || [];

        const safeName = n => String(n || 'dossier').replace(/[\\/:*?"<>|#]/g, '-').slice(0, 120);
        try {
          if (freshPlan) {
            // no-op this invocation: snapshot the plan and hand off to the chain
          } else if (state.phase === 'dossiers') {
            const idx = state.dossiers.length;
            if (idx >= state.targets.length) {
              state.phase = 'digests';
            } else {
              const t = state.targets[idx];
              const d = await generateDossier(t.buyerId, t.name || '', { why_selected: t.triage_reason || null, graded_signals: t.signals || [] });
              d._signal_count = t.signal_count; d._intent_score = t.intent_score; d._strong_signals = t.strong_signals;
              d._max_relevance = t.max_relevance; d._triage_reason = t.triage_reason || null;
              state.dossiers.push(d);
              try {
                const pdf = await renderPdfBuffer(serverDossierHtml(d));
                const up = await blobPut(`weekly/${state.week}/pdf/${safeName(d.school_name)}.pdf`, pdf, 'application/pdf');
                state.pdfs.push(pdfEntry(d, up.url, state.week));
                state.pdf_ok++;
              } catch (e) { state.pdf_fail++; state.errors.push(`pdf ${d.school_name}: ${e.message}`.slice(0, 200)); }
              if (state.dossiers.length >= state.targets.length) state.phase = 'digests';
            }
          } else if (state.phase === 'digests') {
            const summaries = state.dossiers.map(d2 => ({
              school_name: d2.school_name, prepared_for: d2.prepared_for, deal_state: d2.deal_state,
              skip_recommended: d2.skip_recommended, theme: d2.dossier?.theme || null, banner: d2.dossier?.banner_text || null
            }));
            state.digests = await runDigests(summaries);
            state.phase = 'save';
          } else if (state.phase === 'save') {
            // One-line hooks for the channel message (single Claude call)
            try {
              const apiKey = process.env.ANTHROPIC_API_KEY;
              const items = state.dossiers.map(d3 => ({
                school: d3.school_name,
                banner: (d3.dossier?.banner_text || '').replace(/<[^>]+>/g, ''),
                top_signal: (state.targets.find(t3 => t3.buyerId === d3.buyerId) || {}).top_signal || null,
                why_selected: (state.targets.find(t3 => t3.buyerId === d3.buyerId) || {}).triage_reason || null
              }));
              const hp = `For each account below, write ONE hook line for a sales Slack message: ≤28 words, concrete and specific (name systems, dollar amounts, dates, contract ends, RFP numbers when present in the data). Lead with what the institution itself said about transfer (why_selected). Never claim a school is "evaluating platforms" or "signals interest" unless the data states it. Competitor conference attendance or a competitor contract is context, not intent, so say it plainly as context. No em dashes, no fluff. DATA: ${JSON.stringify(items)}
Return VALID JSON only: {"hooks": {"<school>": "<hook>"}}`;
              const hr = await fetch('https://api.anthropic.com/v1/messages', {
                method: 'POST',
                headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
                body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 2500, messages: [{ role: 'user', content: hp }] })
              });
              const hj = await hr.json();
              const ht = (hj.content?.[0]?.text || '').replace(/^```(?:json)?\s*/gim, '').replace(/\s*```\s*$/gim, '');
              state.hooks = JSON.parse(ht.slice(ht.indexOf('{'), ht.lastIndexOf('}') + 1).replace(/,(\s*[\}\]])/g, '$1')).hooks || {};
            } catch (e) { state.hooks = {}; state.errors.push(`hooks: ${e.message}`.slice(0, 150)); }

            const bundle = {
              week: state.week, targets: state.targets, dossiers: state.dossiers, digests: state.digests,
              pdfs: state.pdfs, hooks: state.hooks, skipped_recent: state.skipped_recent, dropped_low: state.dropped_low || [], triage_error: state.triage_error || null, rfp_count: state.rfp_count,
              saved_at: new Date().toISOString(), saved_by: 'weekly-cron', folder_url: DRIVE_FOLDER_LINK
            };
            await blobPut(`weekly/${state.week}/bundle.json`, Buffer.from(JSON.stringify(bundle)), 'application/json');
            state.phase = 'notify';
          } else if (state.phase === 'notify') {
            // 1) Mirror to Google Drive via n8n (acts as Daniel's user OAuth)
            const n8nHook = process.env.N8N_WEEKLY_WEBHOOK_URL;
            if (n8nHook) {
              try {
                const nr = await fetch(n8nHook, {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ week: state.week, pdfs: state.pdfs, drive_folder: DRIVE_FOLDER_LINK })
                });
                state.n8n_mirror = nr.ok ? 'sent' : `HTTP ${nr.status}`;
              } catch (e) { state.n8n_mirror = `error: ${e.message}`.slice(0, 150); }
            } else state.n8n_mirror = 'skipped (N8N_WEEKLY_WEBHOOK_URL not set)';

            // 2) Single channel message to #team-sales (Weekly Signal Dossiers format)
            // 5 = RFP or two or more explicit "we need transfer help" statements; 4 = one explicit statement; 3 = transfer named as a priority, no stated action
            const score5 = t3 => (t3?.top_signal?.type === 'RFP' || t3?.strong_signals >= 2) ? 5 : (t3?.strong_signals >= 1 || t3?.max_relevance >= 3) ? 4 : 3;
            const stateOf = d3 => {
              const s0 = String(d3.state_used || d3.dossier?.state || '').toUpperCase().trim();
              if (s0) return s0;
              const m2 = String(d3.dossier?.context_line || '').match(/\b([A-Z]{2})\s*$/);
              return m2 ? m2[1] : null;
            };
            const repMention = name => {
              const r5 = WEEKLY_REPS.find(x => x.name === name);
              return r5 ? `<@${r5.slackId}>` : (name || 'Unassigned');
            };
            // Territory fallback at render time too (covers dossiers saved before the fix)
            const assignedRep = d3 => d3.prepared_for || STATE_TO_REP[stateOf(d3) || ''] || null;
            const rows2 = state.dossiers
              .map(d3 => ({ d: d3, t: state.targets.find(t3 => t3.buyerId === d3.buyerId) || {}, p: (state.pdfs || []).find(p2 => p2.school === d3.school_name) }))
              .sort((a, b) => ((b.t.max_relevance || 0) - (a.t.max_relevance || 0)) || ((b.t.intent_score || 0) - (a.t.intent_score || 0)));
            const lines = rows2.map((r6, i) => {
              const st = stateOf(r6.d);
              const hook = slackEsc((state.hooks || {})[r6.d.school_name] || String(r6.d.dossier?.banner_text || '').replace(/<[^>]+>/g, '').slice(0, 140));
              const bridge = slackEsc(r6.t.top_signal?.bridge || r6.t.top_signal?.type || 'signals');
              const link = r6.p ? `<${r6.p.url}|Dossier>` : 'PDF pending';
              return `${i + 1}. ${slackEsc(r6.d.school_name)}${st ? ` (${st})` : ''} | ${score5(r6.t)}/5 | ${hook} | ${bridge} | ${repMention(assignedRep(r6.d))} | ${link}`;
            });
            const notes = [];
            if ((state.skipped_recent || []).length) notes.push(`${slackEsc(state.skipped_recent.join(', '))} re-surfaced but were dossiered within the last 90 days, so they were skipped.`);
            if (!state.rfp_count) notes.push('No new RFP/RFI signals came out of the bridges this week.');
            if ((state.dropped_low || []).length) notes.push(`Set aside as weak signals (competitor conference travel, expense lines, generic enrollment talk): ${slackEsc(state.dropped_low.slice(0, 8).join(', '))}${state.dropped_low.length > 8 ? ` and ${state.dropped_low.length - 8} more` : ''}.`);
            if (state.triage_error) notes.push('Candidly, the signal triage step failed this week, so ranking fell back to signal type. Treat scores with caution.');
            const header = `Here are the top ${rows2.length} leads this week with full dossiers.\n`;
            const footer =
              (notes.length ? `\n\nNotes: ${notes.join(' ')}` : '') +
              `\n\nAll PDFs: ${DRIVE_FOLDER_LINK}`;
            const chunks = slackChunks(header, lines, footer);

            state.dm_ok = 0; state.dm_fail = 0;
            const testEmail = process.env.SLACK_TEST_EMAIL;
            try {
              for (let ci = 0; ci < chunks.length; ci++) {
                const prefix = ci === 0 && testEmail ? `🧪 *[TEST — would post to ${process.env.SLACK_SALES_CHANNEL || '#team-sales'}]*\n` : '';
                if (testEmail) await slackDmByEmail(testEmail, prefix + chunks[ci]);
                else await slackApi('chat.postMessage', { channel: process.env.SLACK_SALES_CHANNEL || '#team-sales', text: chunks[ci], unfurl_links: false });
              }
              state.dm_ok = chunks.length;
            } catch (e) { state.dm_fail = 1; state.errors.push(`slack channel: ${e.message}`.slice(0, 200)); }
            state.phase = 'done';
            state.finished_at = new Date().toISOString();
          }
        } catch (e) {
          state.errors.push(`${state.phase}: ${e.message}`.slice(0, 300));
          state.retry = (state.retry || 0) + 1;
          if (state.retry > 3) { state.phase = 'done'; state.finished_at = new Date().toISOString(); state.aborted = true; }
        }

        // Snapshot for cron_status + stall detection (best effort)
        state.updated_at = new Date().toISOString();
        try { await blobPut(`weekly/${state.week}/state.json`, Buffer.from(JSON.stringify(state)), 'application/json'); }
        catch (e) { console.error('[weekly snapshot]', e.message); }

        // Chain the next step: POST the full state; wait long enough to
        // guarantee dispatch, then abort (the next invocation keeps running).
        if (state.phase !== 'done') {
          try {
            const nextUrl = `https://${req.headers.host}/api/starbridge?action=weekly&sub=cron&week=${state.week}&secret=${chainSecret}`;
            const ctrl = new AbortController();
            // Wait long enough to GUARANTEE the next invocation has received the
            // request and started executing (TLS + body + cold start), then abort
            // our side — the downstream function keeps running on its own.
            const tm = setTimeout(() => ctrl.abort(), 10000);
            await fetch(nextUrl, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(state), signal: ctrl.signal
            }).catch(() => {});
            clearTimeout(tm);
          } catch {}
        }
        return res.status(200).json({
          ok: true, phase: state.phase, week: state.week,
          dossiers_done: state.dossiers.length, targets: (state.targets || []).length,
          pdf_ok: state.pdf_ok, pdf_fail: state.pdf_fail, errors: state.errors.slice(-3)
        });
      }

      // --- delmsg: delete a bot-posted message (admin cleanup, cron-secret protected) ---
      if (sub === 'delmsg') {
        const ts = url.searchParams.get('ts');
        if (!ts) return res.status(400).json({ error: 'ts required' });
        const ch = url.searchParams.get('channel') || 'C02JTCZQQ65';
        await slackApi('chat.delete', { channel: ch, ts });
        return res.status(200).json({ ok: true, deleted: ts, channel: ch });
      }

      // --- resend: rebuild + resend the Slack message from the SAVED bundle ---
      // (no regeneration — use after fixing Slack credentials)
      if (sub === 'resend') {
        const bundle = await blobReadJson(`weekly/${week}/bundle.json`);
        if (!bundle) return res.status(404).json({ error: `No saved bundle for week ${week}` });
        // 5 = RFP or two or more explicit "we need transfer help" statements; 4 = one explicit statement; 3 = transfer named as a priority, no stated action
            const score5 = t3 => (t3?.top_signal?.type === 'RFP' || t3?.strong_signals >= 2) ? 5 : (t3?.strong_signals >= 1 || t3?.max_relevance >= 3) ? 4 : 3;
        const stateOf = d3 => {
          const s0 = String(d3.state_used || d3.dossier?.state || '').toUpperCase().trim();
          if (s0) return s0;
          const m2 = String(d3.dossier?.context_line || '').match(/\b([A-Z]{2})\s*$/); return m2 ? m2[1] : null;
        };
        const repMention = name => { const r5 = WEEKLY_REPS.find(x => x.name === name); return r5 ? `<@${r5.slackId}>` : (name || 'Unassigned'); };
        // Territory fallback at render time too (covers dossiers saved before the fix)
        const assignedRep = d3 => d3.prepared_for || STATE_TO_REP[stateOf(d3) || ''] || null;
        const rows2 = (bundle.dossiers || [])
          .map(d3 => ({ d: d3, t: (bundle.targets || []).find(t3 => t3.buyerId === d3.buyerId) || {}, p: (bundle.pdfs || []).find(p2 => p2.school === d3.school_name) }))
          .sort((a, b) => ((b.t.max_relevance || 0) - (a.t.max_relevance || 0)) || ((b.t.intent_score || 0) - (a.t.intent_score || 0)));
        const lines = rows2.map((r6, i) => {
          const st = stateOf(r6.d);
          const hook = slackEsc((bundle.hooks || {})[r6.d.school_name] || String(r6.d.dossier?.banner_text || '').replace(/<[^>]+>/g, '').slice(0, 140));
          const bridge = slackEsc(r6.t.top_signal?.bridge || r6.t.top_signal?.type || 'signals');
          const link = r6.p ? `<${r6.p.url}|Dossier>` : 'PDF pending';
          return `${i + 1}. ${slackEsc(r6.d.school_name)}${st ? ` (${st})` : ''} | ${score5(r6.t)}/5 | ${hook} | ${bridge} | ${repMention(assignedRep(r6.d))} | ${link}`;
        });
        const notes = [];
        if ((bundle.skipped_recent || []).length) notes.push(`${slackEsc(bundle.skipped_recent.join(', '))} re-surfaced but were dossiered within the last 90 days, so they were skipped.`);
        if (!bundle.rfp_count) notes.push('No new RFP/RFI signals came out of the bridges this week.');
        if ((bundle.dropped_low || []).length) notes.push(`Set aside as weak signals (competitor conference travel, expense lines, generic enrollment talk): ${slackEsc(bundle.dropped_low.slice(0, 8).join(', '))}${bundle.dropped_low.length > 8 ? ` and ${bundle.dropped_low.length - 8} more` : ''}.`);
        if (bundle.triage_error) notes.push('Candidly, the signal triage step failed this week, so ranking fell back to signal type. Treat scores with caution.');
        const header = `Here are the top ${rows2.length} leads this week with full dossiers.\n`;
        const footer =
          (notes.length ? `\n\nNotes: ${notes.join(' ')}` : '') +
          `\n\nAll PDFs: ${DRIVE_FOLDER_LINK}`;
        const chunks = slackChunks(header, lines, footer);
        // Debug: return the exact chunks instead of sending
        if (url.searchParams.get('dry') === '1') {
          return res.status(200).json({ dry: true, chunk_count: chunks.length, chunk_lengths: chunks.map(c => c.length), chunks });
        }
        const testEmail = process.env.SLACK_TEST_EMAIL;
        try {
          for (let ci = 0; ci < chunks.length; ci++) {
            const prefix = ci === 0 && testEmail ? `🧪 *[TEST — would post to ${process.env.SLACK_SALES_CHANNEL || '#team-sales'}]*\n` : '';
            if (testEmail) await slackDmByEmail(testEmail, prefix + chunks[ci]);
            else await slackApi('chat.postMessage', { channel: process.env.SLACK_SALES_CHANNEL || '#team-sales', text: chunks[ci], unfurl_links: false });
          }
          return res.status(200).json({ ok: true, sent_to: testEmail ? `DM ${testEmail} (test mode)` : (process.env.SLACK_SALES_CHANNEL || '#team-sales'), lines: rows2.length, messages: chunks.length });
        } catch (e) {
          return res.status(502).json({ error: `Slack: ${e.message}` });
        }
      }

      // --- mirror: re-send a saved week's PDFs to the n8n mirror webhook ---
      // (Drive copy + HubSpot company attachment). Use to backfill or to retry
      // after an n8n change. Does not regenerate or post to Slack.
      if (sub === 'mirror') {
        const n8nHook = process.env.N8N_WEEKLY_WEBHOOK_URL;
        if (!n8nHook) return res.status(500).json({ error: 'N8N_WEEKLY_WEBHOOK_URL not set' });
        const bundle = await blobReadJson(`weekly/${week}/bundle.json`);
        if (!bundle) return res.status(404).json({ error: `No saved bundle for week ${week}` });
        // Rebuild entries from the saved dossiers so older bundles get the
        // HubSpot id and summary fields too.
        const pdfs = (bundle.pdfs || []).map(p => {
          const d = (bundle.dossiers || []).find(d2 => d2.school_name === p.school);
          return d ? { ...pdfEntry(d, p.url, bundle.week), ...(p.prepared_for && !d.prepared_for ? { prepared_for: p.prepared_for } : {}) } : { ...p, week: bundle.week };
        }).filter(p => p.confidence !== 'do_not_send');
        const only = url.searchParams.get('school');
        const payload = { week: bundle.week, pdfs: only ? pdfs.filter(p => (p.school || '').toLowerCase().includes(only.toLowerCase())) : pdfs, drive_folder: DRIVE_FOLDER_LINK, replay: true };
        const nr = await fetch(n8nHook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        const body = await nr.text().catch(() => '');
        return res.status(nr.ok ? 200 : 502).json({ ok: nr.ok, status: nr.status, sent: payload.pdfs.length, week: bundle.week, n8n: body.slice(0, 500) });
      }

      // --- cron_status: progress of the automatic run (for the dashboard) ---
      if (sub === 'cron_status') {
        const st = await blobReadJson(`weekly/${week}/state.json`);
        if (!st) return res.status(200).json({ week, phase: 'not_started' });
        return res.status(200).json({
          week, phase: st.phase, dossiers_done: (st.dossiers || []).length, targets: (st.targets || []).length,
          pdf_ok: st.pdf_ok, pdf_fail: st.pdf_fail, dm_ok: st.dm_ok, dm_fail: st.dm_fail, n8n_mirror: st.n8n_mirror,
          started_at: st.started_at, finished_at: st.finished_at, errors: (st.errors || []).slice(-5),
          folder_url: DRIVE_FOLDER_LINK
        });
      }

      return res.status(400).json({ error: `unknown weekly sub: ${sub}` });
    }

    // ===== ANALYTICS: aggregate signals overview =====
    if (action === 'analytics') {
      const period = url.searchParams.get('period') || 'LastThirtyDays';
      const [hotSignals, newSignals, rfpSignals, meetingSignals, jobChangeSignals] = await Promise.all([
        listTopRecentSignals({ pageSize: 100, sort: 'Hotness', relativeDatePeriodFrom: period }),
        listTopRecentSignals({ pageSize: 100, sort: 'Date',    relativeDatePeriodFrom: period }),
        listTopRecentSignals({ pageSize: 30,  filterType: ['RFP'],       relativeDatePeriodFrom: period }),
        listTopRecentSignals({ pageSize: 30,  filterType: ['Meeting'],   relativeDatePeriodFrom: period }),
        listTopRecentSignals({ pageSize: 30,  filterType: ['JobChange'], relativeDatePeriodFrom: period })
      ]);

      // Aggregate
      const allRows = [...(hotSignals.result || []), ...(newSignals.result || [])];
      const buyerCounts = {};
      const buyerLastSeen = {};
      const signalsByType = {};
      const bridgeCounts = {};
      for (const s of allRows) {
        const type = s.bridge?.filterType;
        if (type) signalsByType[type] = (signalsByType[type] || 0) + 1;
        const bridgeName = s.bridge?.name;
        if (bridgeName) bridgeCounts[bridgeName] = (bridgeCounts[bridgeName] || 0) + 1;
        const buyerId = s.row?.buyerId;
        if (buyerId) {
          if (!buyerCounts[buyerId]) buyerCounts[buyerId] = { buyerId, count: 0, sample_row_name: s.row.name };
          buyerCounts[buyerId].count++;
          const when = s.row.updatedAt;
          if (when && (!buyerLastSeen[buyerId] || when > buyerLastSeen[buyerId])) buyerLastSeen[buyerId] = when;
        }
      }
      const topBuyers = Object.values(buyerCounts)
        .map(b => ({ ...b, last_seen: buyerLastSeen[b.buyerId] || null }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 20);

      const topN = (obj, n = 15) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ label: k, count: v }));

      const compactSignal = (s) => ({
        buyer_id: s.row?.buyerId || null,
        bridge_name: s.bridge?.name,
        filter_type: s.bridge?.filterType,
        row_name: s.row?.name,
        status: s.row?.status,
        updated_at: s.row?.updatedAt
      });

      return res.status(200).json({
        period,
        total_signals: allRows.length,
        unique_buyers: Object.keys(buyerCounts).length,
        signals_by_type: signalsByType,
        top_bridges: topN(bridgeCounts, 10),
        top_buyers: topBuyers,
        hottest: (hotSignals.result || []).slice(0, 15).map(compactSignal),
        recent_rfps:        (rfpSignals.result || []).slice(0, 15).map(compactSignal),
        recent_meetings:    (meetingSignals.result || []).slice(0, 15).map(compactSignal),
        recent_job_changes: (jobChangeSignals.result || []).slice(0, 15).map(compactSignal)
      });
    }

    // ===== SIGNALS LIST (default) =====
    const sort = url.searchParams.get('sort') || 'Hotness';
    const period = url.searchParams.get('period') || 'LastThirtyDays';
    const pageSize = Math.min(parseInt(url.searchParams.get('pageSize') || '50', 10), 100);
    const filterTypeRaw = url.searchParams.get('filterType');
    const filterType = filterTypeRaw ? filterTypeRaw.split(',').filter(Boolean) : undefined;
    const statusRaw = url.searchParams.get('status');
    const status = statusRaw ? statusRaw.split(',').filter(Boolean) : undefined;

    const data = await listTopRecentSignals({
      pageSize, sort, filterType, status, relativeDatePeriodFrom: period
    });
    return res.status(200).json(data);

  } catch (e) {
    if (e.status === 401) return res.status(502).json({ error: 'starbridge_unauthorized', detail: 'Check STARBRIDGE_API_KEY' });
    return res.status(502).json({ error: 'starbridge_failed', detail: e.message });
  }
}
