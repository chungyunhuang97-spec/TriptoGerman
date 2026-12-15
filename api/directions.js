// 交通時間代理：在伺服器端呼叫 Google Routes API，金鑰只存在 Vercel 環境變數（GOOGLE_MAPS_API_KEY），
// 不會出現在前端程式碼。沒有設定金鑰時回 501，前端會改用免費的 OSRM 與估算值。
//
// GET /api/directions?from=lat,lng&to=lat,lng&dep=2027-01-14T10:00:00Z
// → { walk: {min, km}, transit: {min, km, lines: ['U4', 'S1']}, drive: {min, km}, source: 'google' }

const ENDPOINT = 'https://routes.googleapis.com/directions/v2:computeRoutes';

const parseLatLng = (s) => {
  const m = String(s || '').match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { latitude: lat, longitude: lng };
};

const waypoint = (ll) => ({ location: { latLng: ll } });

/** 班表通常只公布幾週到幾個月：太遠或已過去的時間，改成「下一個同星期幾、同時刻」 */
function nearFuture(dep) {
  const now = Date.now();
  const d = new Date(dep);
  if (Number.isNaN(d.getTime())) return null;
  if (d.getTime() > now + 60_000 && d.getTime() < now + 30 * 86400_000) return d;
  const week = 7 * 86400_000;
  let t = d.getTime();
  if (t <= now) t += Math.ceil((now - t) / week + 0.01) * week;
  else t -= Math.floor((t - now) / week) * week;
  return new Date(t);
}

async function compute(key, body, fieldMask) {
  const r = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': fieldMask },
    body: JSON.stringify(body)
  });
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    throw new Error(`routes ${r.status}: ${text.slice(0, 200)}`);
  }
  const data = await r.json();
  return data.routes?.[0] || null;
}

const toResult = (route) =>
  route && route.duration
    ? { min: Math.max(1, Math.round(parseInt(route.duration, 10) / 60)), km: Math.round((route.distanceMeters || 0) / 100) / 10 }
    : null;

function transitLines(route) {
  const lines = [];
  for (const leg of route?.legs || []) {
    for (const step of leg.steps || []) {
      const line = step.transitDetails?.transitLine;
      if (!line) continue;
      const name = line.nameShort || line.name || line.vehicle?.name?.text;
      if (name && lines[lines.length - 1] !== name) lines.push(name);
    }
  }
  return lines;
}

// ── 防濫用：這支 API 會花 Google Routes 的額度，避免被別人拿去當免費路線服務 ──
// 1. 只接受從本站頁面發出的請求（瀏覽器會自動帶 Sec-Fetch-Site / Origin / Referer）
// 2. 座標只接受這趟旅程的範圍（德國及周邊，含布拉格）
// 3. 同一個 IP 每分鐘最多 30 次（serverless 各實例各自計數，屬於盡力而為）
// 真正的費用上限請在 Google Cloud Console 為 Routes API 設定每日配額。
const BOUNDS = { minLat: 45, maxLat: 56, minLng: 4, maxLng: 20 };
const inBounds = (ll) =>
  ll.latitude >= BOUNDS.minLat && ll.latitude <= BOUNDS.maxLat && ll.longitude >= BOUNDS.minLng && ll.longitude <= BOUNDS.maxLng;

function sameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const from = req.headers.origin || req.headers.referer;
  if (!from || !host) return false;
  try {
    return new URL(from).host === host;
  } catch {
    return false;
  }
}

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > 30;
}

export default async function handler(req, res) {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) {
    res.status(501).json({ error: 'no_key' });
    return;
  }
  if (!sameOrigin(req)) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (rateLimited(ip)) {
    res.status(429).json({ error: 'rate_limited' });
    return;
  }
  const origin = parseLatLng(req.query.from);
  const destination = parseLatLng(req.query.to);
  if (!origin || !destination) {
    res.status(400).json({ error: 'bad_coords' });
    return;
  }
  if (!inBounds(origin) || !inBounds(destination)) {
    res.status(400).json({ error: 'out_of_area' });
    return;
  }

  const base = { origin: waypoint(origin), destination: waypoint(destination), languageCode: 'zh-TW', units: 'METRIC' };
  const mask = 'routes.duration,routes.distanceMeters';
  const transitMask = `${mask},routes.legs.steps.transitDetails.transitLine.nameShort,routes.legs.steps.transitDetails.transitLine.name,routes.legs.steps.transitDetails.transitLine.vehicle.name`;
  const dep = req.query.dep ? nearFuture(req.query.dep) : null;

  const transit = async () => {
    const body = { ...base, travelMode: 'TRANSIT' };
    if (dep) body.departureTime = dep.toISOString();
    let route = await compute(key, body, transitMask).catch(() => null);
    if (!route && dep) route = await compute(key, { ...base, travelMode: 'TRANSIT' }, transitMask).catch(() => null);
    const out = toResult(route);
    return out ? { ...out, lines: transitLines(route) } : null;
  };

  try {
    const [walk, transitRes, drive] = await Promise.all([
      compute(key, { ...base, travelMode: 'WALK' }, mask).then(toResult).catch(() => null),
      transit(),
      compute(key, { ...base, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE' }, mask).then(toResult).catch(() => null)
    ]);
    if (!walk && !transitRes && !drive) {
      res.status(502).json({ error: 'no_routes' });
      return;
    }
    // 同一組座標的結果一天內可由 CDN 快取，減少 API 用量
    res.setHeader('Cache-Control', 'public, s-maxage=86400, max-age=3600');
    res.status(200).json({ walk, transit: transitRes, drive, source: 'google' });
  } catch (e) {
    console.error('directions upstream error', e);
    res.status(502).json({ error: 'upstream' });
  }
}
