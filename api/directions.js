// 交通時間代理：在伺服器端呼叫 Google Routes API，金鑰只存在 Vercel 環境變數（GOOGLE_MAPS_API_KEY），
// 不會出現在前端程式碼。沒有設定金鑰時回 501，前端會改用免費的 OSRM 與估算值。
//
// GET /api/directions?from=lat,lng&to=lat,lng&dep=2027-01-14T10:00:00Z
// → { walk: {min, km}, transit: {min, km, lines: ['U4', 'S1']}, drive: {min, km}, source: 'google', partial }
//    每項另有 steps（逐步路線，同一次查詢附帶，不多花額度）：
//      大眾運輸 [{ walk: 分, km } | { line, vehicle, color, textColor, from, to, headsign, stops, min }]
//      步行・開車 [{ text, km }]
//    partial = true 代表有些交通方式查詢失敗，前端會用原本的方案補上
//
// 可使用 Google 的 Maps Demo Key（免綁帳單，每個 API 每天 100 次）。額度用完或金鑰失效時回
// 429 quota／503 key_error，附上 retryAfter（秒），這段時間前端直接改用 OSRM 與估算值。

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
    const err = new Error(`routes ${r.status}: ${text.slice(0, 200)}`);
    if (r.status === 429) err.pause = { status: 429, error: 'quota', seconds: 3600 };
    else if (r.status === 401 || r.status === 403 || /API_KEY_INVALID|API key/i.test(text)) {
      err.pause = { status: 503, error: 'key_error', seconds: 600 };
    }
    throw err;
  }
  const data = await r.json();
  return data.routes?.[0] || null;
}

const toResult = (route) =>
  route && route.duration
    ? { min: Math.max(1, Math.round(parseInt(route.duration, 10) / 60)), km: Math.round((route.distanceMeters || 0) / 100) / 10 }
    : null;

const seconds = (d) => parseInt(d, 10) || 0;
const toKm = (m) => Math.round((m || 0) / 100) / 10;
const allSteps = (route) => (route?.legs || []).flatMap((leg) => leg.steps || []);
const hex = (c) => (/^#[0-9a-f]{6}$/i.test(c || '') ? c : null);

/** 大眾運輸的逐步路線：連續的步行合併成一段 */
function transitSteps(route) {
  const out = [];
  let walk = null;
  for (const step of allSteps(route)) {
    const t = step.transitDetails;
    if (!t) {
      if (!walk) out.push((walk = { sec: 0, m: 0 }));
      walk.sec += seconds(step.staticDuration);
      walk.m += step.distanceMeters || 0;
      continue;
    }
    walk = null;
    const line = t.transitLine || {};
    const stop = t.stopDetails || {};
    const ride = (Date.parse(stop.arrivalTime) - Date.parse(stop.departureTime)) / 1000 || seconds(step.staticDuration);
    out.push({
      line: line.nameShort || line.name || '',
      vehicle: line.vehicle?.name?.text || '',
      color: hex(line.color),
      textColor: hex(line.textColor),
      from: stop.departureStop?.name || '',
      to: stop.arrivalStop?.name || '',
      headsign: t.headsign || '',
      stops: t.stopCount || 0,
      min: Math.max(1, Math.round(ride / 60))
    });
  }
  return out
    .map((s) => (s.sec == null ? s : { walk: Math.round(s.sec / 60), km: toKm(s.m) }))
    .filter((s) => s.walk !== 0);
}

const roadSteps = (route) =>
  allSteps(route)
    .filter((s) => s.navigationInstruction?.instructions)
    .map((s) => ({ text: s.navigationInstruction.instructions, km: Math.round((s.distanceMeters || 0) / 10) / 100 }));

const toRoad = (route) => {
  const out = toResult(route);
  return out && { ...out, steps: roadSteps(route) };
};

function transitLines(steps) {
  const lines = [];
  for (const s of steps) {
    const name = s.line || s.vehicle;
    if (name && lines[lines.length - 1] !== name) lines.push(name);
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

// 額度用完或金鑰失效後，暫停呼叫 Google 一段時間（同一個實例內有效）
let paused = null; // { until, status, error }

function sendPaused(res) {
  const retryAfter = Math.max(1, Math.ceil((paused.until - Date.now()) / 1000));
  res.setHeader('Cache-Control', 'no-store');
  res.status(paused.status).json({ error: paused.error, retryAfter });
}

// 步行超過這個直線距離就不查，省下額度
const MAX_WALK_KM = 5;
function straightKm(a, b) {
  const rad = Math.PI / 180;
  const x = (b.longitude - a.longitude) * rad * Math.cos(((a.latitude + b.latitude) / 2) * rad);
  const y = (b.latitude - a.latitude) * rad;
  return Math.hypot(x, y) * 6371;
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
    res.status(429).json({ error: 'rate_limited', retryAfter: 60 });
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
  const roadMask = `${mask},routes.legs.steps.distanceMeters,routes.legs.steps.navigationInstruction.instructions`;
  const transitMask = [
    mask,
    'distanceMeters',
    'staticDuration',
    'transitDetails.headsign',
    'transitDetails.stopCount',
    'transitDetails.stopDetails',
    'transitDetails.transitLine'
  ].join(',routes.legs.steps.');
  const dep = req.query.dep ? nearFuture(req.query.dep) : null;

  if (paused && Date.now() < paused.until) {
    sendPaused(res);
    return;
  }

  const transit = async () => {
    const body = { ...base, travelMode: 'TRANSIT' };
    let route = null;
    if (dep) {
      route = await compute(key, { ...body, departureTime: dep.toISOString() }, transitMask).catch((e) => {
        if (e.pause) throw e; // 額度或金鑰問題，重試也沒用
        return null;
      });
    }
    if (!route) route = await compute(key, body, transitMask);
    const out = toResult(route);
    if (!out) return null;
    const steps = transitSteps(route);
    return { ...out, lines: transitLines(steps), steps };
  };

  const settled = await Promise.allSettled([
    straightKm(origin, destination) <= MAX_WALK_KM ? compute(key, { ...base, travelMode: 'WALK' }, roadMask).then(toRoad) : null,
    transit(),
    compute(key, { ...base, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE' }, roadMask).then(toRoad)
  ]);
  const errors = settled.filter((r) => r.status === 'rejected').map((r) => r.reason);
  errors.forEach((e) => console.error('directions upstream error', e.message));
  const pause = errors.find((e) => e.pause)?.pause;
  if (pause) paused = { until: Date.now() + pause.seconds * 1000, status: pause.status, error: pause.error };

  const [walk, transitRes, drive] = settled.map((r) => (r.status === 'fulfilled' ? r.value : null));
  if (!walk && !transitRes && !drive) {
    if (pause) {
      sendPaused(res);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: errors.length ? 'upstream' : 'no_routes' });
    return;
  }
  const partial = errors.length > 0;
  // 同一組座標的完整結果一天內可由 CDN 快取，減少 API 用量；不完整的結果不快取
  res.setHeader('Cache-Control', partial ? 'no-store' : 'public, s-maxage=86400, max-age=3600');
  res.status(200).json({ walk, transit: transitRes, drive, source: 'google', partial });
}
