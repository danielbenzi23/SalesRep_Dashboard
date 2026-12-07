// One pacing gate for every HubSpot request this function instance makes.
//
// HubSpot allows about 5 searches per second for the whole account, and that
// allowance is shared by this dashboard, the RevOps dashboard and the n8n
// workflows. Firing 30 searches at once does not make the page faster: most
// come back "secondly limit", wait, and retry, and a few run out of retries
// and fail the whole load. Starting them a quarter of a second apart is both
// quicker and reliable.
const GAP_MS = 250;
let nextStart = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function hsGate() {
  const now = Date.now();
  const at = Math.max(now, nextStart);
  nextStart = at + GAP_MS;
  if (at > now) await sleep(at - now);
}

// Wait before retrying a "secondly limit" answer. Another function (or the
// other dashboard) is using the allowance, so back off with some spread.
export const MAX_RETRIES = 9;
export function retryDelay(attempt) {
  return Math.min(5000, 500 * Math.pow(1.5, attempt)) + Math.random() * 400;
}

// Small in-memory cache, per function instance. Lets several people (or
// several panels) asking for the same numbers within a few minutes share one
// trip to HubSpot. Also shares a load that is still in flight.
const store = new Map();
export async function cached(key, ttlMs, load) {
  const hit = store.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  const v = Promise.resolve().then(load);
  store.set(key, { t: Date.now(), v });
  try { return await v; } catch (e) { store.delete(key); throw e; }
}
