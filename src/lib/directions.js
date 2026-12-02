// 景點之間的交通時間：步行・大眾運輸・開車
// 1. 先查快取（記憶體 + localStorage，7 天）
// 2. /api/directions（Google Routes API，經伺服器代理，金鑰不進前端）
// 3. 沒設定金鑰或失敗：步行・開車改用免費 OSRM（routing.openstreetmap.de），大眾運輸用距離估算
// 4. 離線：全部用距離估算
import { haversineKm } from './util';

const TTL = 7 * 86400_000;
const LS_KEY = 'trip_travel_v1';
const mem = new Map();
let apiState = 'unknown'; // unknown | ok | off（沒有 API 或沒設金鑰，這次開啟不再嘗試）

function loadStore() {
  try {
    return JSON.parse(localStorage.getItem(LS_KEY) || '{}');
  } catch {
    return {};
  }
}

function saveEntry(key, value) {
  try {
    const all = loadStore();
    const now = Date.now();
    Object.keys(all).forEach((k) => {
      if (now - (all[k]?.t || 0) > TTL) delete all[k];
    });
    all[key] = { t: now, v: value };
    localStorage.setItem(LS_KEY, JSON.stringify(all));
  } catch {
    /* 無痕模式等情況下不快取 */
  }
}

const r4 = (x) => Number(x).toFixed(4);
const cacheKey = (a, b) => `${r4(a.lat)},${r4(a.lng)}>${r4(b.lat)},${r4(b.lng)}`;

/** 只用距離推算（離線或其他來源都失敗時） */
export function estimateTravel(a, b) {
  const straight = haversineKm(a, b);
  const road = straight * 1.3;
  const walk = { min: Math.max(1, Math.round((road / 4.5) * 60)), km: round1(road) };
  let transit;
  let drive;
  if (straight <= 25) {
    // 市區：等車與步行到站約 8 分，車行平均 20 km/h
    transit = { min: Math.round(8 + (road / 20) * 60), km: round1(road), lines: [] };
    drive = { min: Math.max(2, Math.round(4 + (road / 25) * 60)), km: round1(road) };
  } else {
    // 城際：ICE／EC 以直線距離約 110 km/h（含進出站 20 分）、高速公路約 105 km/h
    transit = { min: Math.round(20 + (straight / 110) * 60), km: Math.round(road), lines: [] };
    drive = { min: Math.round(10 + (road / 105) * 60), km: Math.round(road) };
  }
  return { walk: straight <= 30 ? walk : null, transit, drive, source: 'estimate' };
}

const round1 = (x) => Math.round(x * 10) / 10;

async function fetchJson(url, ms = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    const type = r.headers.get('content-type') || '';
    if (!type.includes('json')) return { status: r.status === 200 ? 404 : r.status, data: null };
    return { status: r.status, data: await r.json() };
  } finally {
    clearTimeout(timer);
  }
}

async function fromGoogle(a, b, dep) {
  if (apiState === 'off') return null;
  const q = new URLSearchParams({ from: `${a.lat},${a.lng}`, to: `${b.lat},${b.lng}` });
  if (dep) q.set('dep', dep);
  try {
    const { status, data } = await fetchJson(`/api/directions?${q}`);
    if (status === 200 && data) {
      apiState = 'ok';
      return data;
    }
    if (status === 404 || status === 501) apiState = 'off';
  } catch {
    /* 網路錯誤：下次再試 */
  }
  return null;
}

async function osrm(profile, a, b) {
  const base = profile === 'foot' ? 'routed-foot' : 'routed-car';
  const url = `https://routing.openstreetmap.de/${base}/route/v1/${profile === 'foot' ? 'foot' : 'driving'}/${a.lng},${a.lat};${b.lng},${b.lat}?overview=false`;
  try {
    const { status, data } = await fetchJson(url);
    const route = status === 200 && data?.code === 'Ok' ? data.routes?.[0] : null;
    if (!route) return null;
    return { min: Math.max(1, Math.round(route.duration / 60)), km: round1(route.distance / 1000) };
  } catch {
    return null;
  }
}

async function fromOsm(a, b) {
  const est = estimateTravel(a, b);
  const [walk, drive] = await Promise.all([est.walk ? osrm('foot', a, b) : null, osrm('car', a, b)]);
  if (!walk && !drive) return null;
  // 大眾運輸沒有免費 API：以實際道路距離修正估算
  const roadKm = drive?.km ?? walk?.km;
  let transit = est.transit;
  if (roadKm != null) {
    transit = roadKm <= 30
      ? { min: Math.round(8 + (roadKm / 20) * 60), km: roadKm, lines: [] }
      : { min: Math.round(20 + (roadKm / 130) * 60), km: Math.round(roadKm), lines: [] };
  }
  return { walk: walk || est.walk, transit, drive: drive || est.drive, source: 'osm' };
}

/**
 * 取得 a → b 的交通時間。dep 為出發時間（ISO，用於大眾運輸班次）。
 * 回傳 { walk, transit, drive, source }，每項為 { min, km, lines? } 或 null。
 */
export async function getTravel(a, b, dep) {
  if (a?.lat == null || b?.lat == null) return null;
  const key = cacheKey(a, b);
  if (mem.has(key)) return mem.get(key);
  const stored = loadStore()[key];
  if (stored && Date.now() - stored.t < TTL) {
    mem.set(key, Promise.resolve(stored.v));
    return stored.v;
  }
  const p = (async () => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return estimateTravel(a, b);
    const g = await fromGoogle(a, b, dep);
    if (g) {
      saveEntry(key, g);
      return g;
    }
    const o = await fromOsm(a, b);
    if (o) {
      saveEntry(key, o);
      return o;
    }
    return estimateTravel(a, b);
  })();
  mem.set(key, p);
  const out = await p;
  if (out.source === 'estimate') mem.delete(key); // 估算值不長期保留，之後有網路再查
  return out;
}

/** 把行程當地日期與時間（例如 2027-01-14、10:30，Europe/Berlin）轉成 UTC ISO */
export function zonedIso(date, time, tz) {
  if (!date || !time || !/^\d{1,2}:\d{2}$/.test(time)) return null;
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
      })
        .formatToParts(new Date(guess))
        .map((p) => [p.type, p.value])
    );
    const asLocal = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
    return new Date(guess - (asLocal - guess)).toISOString();
  } catch {
    return null;
  }
}
