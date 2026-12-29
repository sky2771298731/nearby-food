'use strict';
/*
 * 附近美食推荐 — 零依赖 Node.js >= 18
 *
 * 数据源（合规路线）：
 *  - 设置了环境变量 AMAP_KEY：服务端代理高德 Web 服务 place/around / place/text，
 *    key 只在服务端使用，绝不下发前端。评分/人均/特色菜来自高德 biz_ext/tag。
 *  - 没设置 AMAP_KEY：OpenStreetMap Overpass 公共接口查真实餐饮 POI（无评分/人均，如实不显示）。
 * 不爬取美团/大众点评/小红书；这三家只做站内搜索外链跳转。
 * 评论是本站自有系统，存 data/comments.json，不预置任何假评论。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const AMAP_KEY = (process.env.AMAP_KEY || '').trim();
const ROOT = __dirname;
const COMMENTS_FILE = path.join(ROOT, 'data', 'comments.json');
const USER_AGENT = 'nearby-food/1.0 (personal DeployVera site; OSM Overpass client)';

/* ---------------- 坐标：WGS84 -> GCJ02（浏览器定位是 WGS84，高德是 GCJ02） ---------------- */
function outOfChina(lng, lat) {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}
function transformLat(x, y) {
  let ret = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  ret += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
  ret += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
  return ret;
}
function transformLng(x, y) {
  let ret = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  ret += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
  ret += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  return ret;
}
function wgs84ToGcj02(lng, lat) {
  if (outOfChina(lng, lat)) return { lng, lat };
  const a = 6378245.0;
  const ee = 0.00669342162296594323;
  let dLat = transformLat(lng - 105, lat - 35);
  let dLng = transformLng(lng - 105, lat - 35);
  const radLat = (lat / 180) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - ee * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / (((a * (1 - ee)) / (magic * sqrtMagic)) * Math.PI);
  dLng = (dLng * 180) / ((a / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return { lng: lng + dLng, lat: lat + dLat };
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(s)));
}

/* ---------------- 工具 ---------------- */
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
// 高德空字段常返回 []，统一成空字符串
function str(v) {
  if (v == null || Array.isArray(v)) return '';
  return String(v).trim();
}
function num(v) {
  const n = parseFloat(str(v));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/* ---------------- 推荐理由：透明规则，只根据真实字段生成 ---------------- */
function makeReason(poi) {
  const parts = [];
  if (poi.rating != null) {
    if (poi.rating >= 4.7) parts.push(`评分 ${poi.rating}，口碑很突出`);
    else if (poi.rating >= 4.5) parts.push(`评分 ${poi.rating}，口碑不错`);
    else if (poi.rating >= 4.2) parts.push(`评分 ${poi.rating}，比较稳妥`);
  }
  if (poi.distance != null) {
    if (poi.distance <= 300) parts.push(`只有 ${poi.distance} 米，步行几分钟就到`);
    else if (poi.distance <= 800) parts.push(`距离 ${poi.distance} 米，很近`);
    else if (poi.distance <= 1500) parts.push(`距离约 ${(poi.distance / 1000).toFixed(1)} 公里`);
  }
  if (poi.cost != null) {
    if (poi.cost <= 50) parts.push(`人均约 ¥${poi.cost}，不贵`);
    else if (poi.cost <= 100) parts.push(`人均约 ¥${poi.cost}，适中`);
    else if (poi.cost >= 200) parts.push(`人均约 ¥${poi.cost}，适合请客/纪念日`);
  }
  if (poi.tags && poi.tags.length) parts.push(`特色菜：${poi.tags.slice(0, 3).join('、')}`);
  if (!parts.length) {
    return poi.type
      ? `是附近的一家${poi.type}，暂无评分/人均数据，建议点下方外链看真实评价再决定`
      : '暂无评分/人均数据，建议点下方外链看真实评价再决定';
  }
  return parts.join('；');
}

/* ---------------- 高德响应解析 ---------------- */
function parseAmapPois(json) {
  const list = (json && Array.isArray(json.pois)) ? json.pois : [];
  return list
    .map((p) => {
      const name = str(p.name);
      if (!name) return null;
      const biz = p.biz_ext && !Array.isArray(p.biz_ext) ? p.biz_ext : {};
      const typeFull = str(p.type);
      const typeParts = typeFull.split(';').filter(Boolean);
      const loc = str(p.location).split(',');
      const photos = Array.isArray(p.photos)
        ? p.photos.map((ph) => str(ph && ph.url)).filter(Boolean).slice(0, 3)
        : [];
      const poi = {
        id: 'amap-' + (str(p.id) || name),
        name,
        type: typeParts.length ? typeParts[typeParts.length - 1] : '',
        typeFull,
        address: str(p.address),
        city: str(p.cityname),
        district: str(p.adname),
        lng: loc.length === 2 ? num(loc[0]) : null,
        lat: loc.length === 2 ? num(loc[1]) : null,
        distance: num(p.distance),
        rating: num(biz.rating),
        cost: num(biz.cost),
        tags: str(p.tag).split(/[;；,，]/).map((t) => t.trim()).filter(Boolean).slice(0, 6),
        photos,
        tel: str(p.tel),
        openingHours: str(biz.open_time || biz.opentime2 || biz.opentime_today),
      };
      poi.reason = makeReason(poi);
      return poi;
    })
    .filter(Boolean);
}

/* ---------------- Overpass (OSM) 响应解析 ---------------- */
const AMENITY_LABEL = { restaurant: '餐厅', cafe: '咖啡馆', fast_food: '快餐' };
const CUISINE_LABEL = {
  chicken: '炸鸡', coffee_shop: '咖啡', chinese: '中餐', japanese: '日料', sushi: '寿司',
  hotpot: '火锅', hot_pot: '火锅', barbecue: '烧烤', bbq: '烧烤', burger: '汉堡',
  pizza: '披萨', noodle: '面条', dumpling: '饺子', seafood: '海鲜', cantonese: '粤菜',
  sichuan: '川菜', korean: '韩餐', thai: '泰餐', indian: '印度菜', italian: '意大利菜',
  french: '法餐', mexican: '墨西哥菜', sandwich: '三明治', ice_cream: '冰淇淋',
  dessert: '甜品', tea: '茶饮', bubble_tea: '奶茶', bakery: '烘焙', regional: '地方菜',
  international: '国际菜', asian: '亚洲菜', steak_house: '牛排', ramen: '拉面',
  snack: '小吃', fast_food: '快餐', grill: '烧烤', cake: '蛋糕', street_food: '街头小吃',
};
function parseOverpass(json, center) {
  const elements = (json && Array.isArray(json.elements)) ? json.elements : [];
  return elements
    .map((el) => {
      const tags = el.tags || {};
      const name = str(tags.name || tags['name:zh']);
      if (!name) return null; // 无名 POI 不展示
      const lat = el.lat != null ? el.lat : el.center && el.center.lat;
      const lng = el.lon != null ? el.lon : el.center && el.center.lon;
      if (lat == null || lng == null) return null;
      const addrParts = [
        tags['addr:city'], tags['addr:district'], tags['addr:street'],
        tags['addr:housenumber'],
      ].map(str).filter(Boolean);
      const cuisine = str(tags.cuisine).split(';').map((c) => c.trim()).filter(Boolean)
        .map((c) => CUISINE_LABEL[c.toLowerCase()] || c);
      const poi = {
        id: `osm-${el.type}-${el.id}`,
        name,
        type: AMENITY_LABEL[tags.amenity] || '餐饮',
        typeFull: str(tags.amenity),
        address: addrParts.join(' '),
        city: str(tags['addr:city']),
        district: str(tags['addr:district']),
        lng, lat,
        distance: center ? haversineMeters(center.lat, center.lng, lat, lng) : null,
        rating: null, // OSM 没有评分，如实留空
        cost: null,   // OSM 没有人均，如实留空
        tags: cuisine,
        photos: [],
        tel: str(tags.phone || tags['contact:phone']),
        openingHours: str(tags.opening_hours),
      };
      poi.reason = makeReason(poi);
      return poi;
    })
    .filter(Boolean)
    .sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9));
}

// 中文菜系关键词 -> OSM cuisine 值（无 key 时本地过滤用）
const CUISINE_KEYWORDS = {
  '火锅': ['hotpot', 'hot_pot'],
  '烧烤': ['barbecue', 'bbq', 'grill'],
  '日料': ['japanese', 'sushi', 'ramen'],
  '粤菜': ['cantonese'],
  '川菜': ['sichuan'],
  '咖啡': ['coffee_shop', 'cafe'],
  '甜品': ['dessert', 'ice_cream', 'cake'],
  '小吃': ['snack', 'fast_food', 'street_food'],
};
function filterByKeyword(pois, keyword) {
  const kw = (keyword || '').trim();
  if (!kw) return pois;
  const cuisineVals = CUISINE_KEYWORDS[kw] || [];
  const cuisineLabels = cuisineVals.map((v) => CUISINE_LABEL[v] || v);
  return pois.filter((p) => {
    if (p.name.includes(kw)) return true;
    if (kw === '咖啡' && p.typeFull === 'cafe') return true;
    if (kw === '小吃' && p.typeFull === 'fast_food') return true;
    return p.tags.some((t) => cuisineLabels.includes(t) || cuisineVals.includes(t.toLowerCase()));
  });
}

/* ---------------- OpenRice 开饭喇实时搜索解析 ----------------
 * 点搜索时实时查 OpenRice 广州站公开搜索页（服务端渲染 HTML），
 * 解析店名/地址/菜系/人均区间/招牌菜/照片。结果缓存 30 分钟减轻对方压力。
 * 美团/大众点评/小红书无公开实时接口且服务器直抓被拦，不抓取。 */
function stripTags(s) {
  return String(s || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function parseOpenRice(htmlText) {
  const sections = String(htmlText || '').split('poi-list-cell-wrapper').slice(1);
  const pois = [];
  for (const sec of sections) {
    const nameM = sec.match(/class="poi-name[^"]*">([\s\S]*?)<\/div>/);
    const name = nameM ? stripTags(nameM[1]) : '';
    if (!name) continue;
    const linkM = sec.match(/href="(\/zh-cn\/guangzhou\/r-[^"]+?)"[^>]*class="poi-list-cell-desktop-right-link-overlay"/)
      || sec.match(/href="(\/zh-cn\/guangzhou\/r-[^"]+?)"/);
    const url = linkM ? 'https://www.openrice.com.cn' + linkM[1].replace(/\/photos\/all\/?$/, '/') : '';
    const idM = url.match(/-r(\d+)\/?$/);
    const addrM = sec.match(/<\/section><div>\s*([^<]{4,80}?)\s*<\/div><div class="poi-list-cell-line-info">/);
    const lineM = sec.match(/poi-list-cell-line-info">([\s\S]*?)<\/div>/);
    const lineParts = lineM ? stripTags(lineM[1]).split('|').map((x) => x.trim()).filter(Boolean) : [];
    const costLabel = lineParts.find((x) => x.includes('¥')) || '';
    const costNums = costLabel.match(/\d+/g);
    const cost = costNums ? Math.round(costNums.reduce((a, b) => a + Number(b), 0) / costNums.length) : null;
    const cuisine = lineParts.filter((x) => !x.includes('¥') && !/营业中|休息中/.test(x)).slice(1).join(' / ');
    const district = lineParts.filter((x) => !x.includes('¥') && !/营业中|休息中/.test(x))[0] || '';
    const tags = [...sec.matchAll(/class="desktop-poi-tag">([\s\S]*?)<\/span>/g)]
      .map((m) => stripTags(m[1])).filter(Boolean).slice(0, 8);
    const photoM = sec.match(/<img src="(https:\/\/cdn2\.orstatic\.com\.cn\/[^"]+)"/);
    const poi = {
      id: 'openrice-' + (idM ? idM[1] : name),
      name,
      type: cuisine || '餐厅',
      typeFull: 'restaurant',
      address: addrM ? stripTags(addrM[1]) : '',
      city: '广州',
      district,
      lng: null, lat: null, distance: null,
      rating: null,
      cost,
      costLabel,
      tags,
      photos: photoM ? [photoM[1]] : [],
      tel: '',
      openingHours: /营业中/.test(sec) ? '营业中（OpenRice 实时状态）' : '',
      source: 'openrice',
      sourceLabel: 'OpenRice 实时搜索',
      url,
    };
    poi.reason = tags.length
      ? `OpenRice 实时搜到，招牌/热门菜：${tags.slice(0, 4).join('、')}${costLabel ? `，人均 ${costLabel}` : ''}`
      : 'OpenRice 实时搜到的附近餐厅';
    pois.push(poi);
    if (pois.length >= 30) break;
  }
  return pois;
}
const openRiceCache = new Map();
async function searchOpenRice(query) {
  const key = query.trim().toLowerCase();
  const cached = openRiceCache.get(key);
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.pois;
  const url = 'https://www.openrice.com.cn/zh-cn/guangzhou/restaurants?what=' + encodeURIComponent(query);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`OpenRice HTTP ${res.status}`);
    const pois = parseOpenRice(await res.text());
    openRiceCache.set(key, { at: Date.now(), pois });
    if (openRiceCache.size > 100) openRiceCache.clear();
    return pois;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 上游请求（带超时） ---------------- */
async function fetchJson(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function searchAmap({ lat, lng, radius, keyword, city }) {
  let url;
  if (lat != null && lng != null) {
    const gcj = wgs84ToGcj02(lng, lat);
    const params = new URLSearchParams({
      key: AMAP_KEY,
      location: `${gcj.lng.toFixed(6)},${gcj.lat.toFixed(6)}`,
      radius: String(radius),
      types: '050000', // 餐饮服务
      keywords: keyword || '',
      extensions: 'all',
      sortrule: 'distance',
      offset: '25',
      page: '1',
      output: 'JSON',
    });
    url = `https://restapi.amap.com/v3/place/around?${params}`;
  } else {
    const params = new URLSearchParams({
      key: AMAP_KEY,
      keywords: keyword || '美食',
      city: city || '',
      types: '050000',
      extensions: 'all',
      offset: '25',
      page: '1',
      output: 'JSON',
    });
    url = `https://restapi.amap.com/v3/place/text?${params}`;
  }
  const json = await fetchJson(url, { headers: { 'User-Agent': USER_AGENT } }, 8000);
  if (json.status !== '1') {
    throw new Error(`高德接口返回错误：${json.info || json.infocode || '未知'}（请检查 AMAP_KEY 是否为 Web服务 key、配额是否用完）`);
  }
  return parseAmapPois(json);
}

// 地名解析（无 key 时按城市/商圈搜）：OSM Nominatim 免费接口，缓存 1 天
const geocodeCache = new Map();
async function geocodePlace(place) {
  const key = place.trim().toLowerCase();
  const cached = geocodeCache.get(key);
  if (cached && Date.now() - cached.at < 24 * 60 * 60 * 1000) return cached.value;
  const url = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&accept-language=zh-CN&q='
    + encodeURIComponent(place);
  const json = await fetchJson(url, { headers: { 'User-Agent': USER_AGENT } }, 15000);
  const hit = Array.isArray(json) && json[0];
  const value = hit ? { lat: Number(hit.lat), lng: Number(hit.lon), displayName: str(hit.display_name) } : null;
  if (value && (!Number.isFinite(value.lat) || !Number.isFinite(value.lng))) return null;
  geocodeCache.set(key, { at: Date.now(), value });
  if (geocodeCache.size > 200) geocodeCache.clear();
  return value;
}

// Overpass 结果缓存 10 分钟，减轻公共接口压力
const overpassCache = new Map();
async function searchOverpass({ lat, lng, radius, keyword }) {
  const cacheKey = `${lat.toFixed(3)},${lng.toFixed(3)},${radius}`;
  const cached = overpassCache.get(cacheKey);
  let pois;
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
    pois = cached.pois;
  } else {
    const query =
      `[out:json][timeout:25];(` +
      `node["amenity"~"^(restaurant|cafe|fast_food)$"]["name"](around:${radius},${lat},${lng});` +
      `way["amenity"~"^(restaurant|cafe|fast_food)$"]["name"](around:${radius},${lat},${lng});` +
      `);out center tags 80;`;
    const endpoints = [
      'https://overpass-api.de/api/interpreter',
      'https://overpass.kumi.systems/api/interpreter',
    ];
    let lastErr = null;
    let json = null;
    for (const ep of endpoints) {
      try {
        // 用 GET 传 data 参数（Overpass 支持；部分网络出口对长 POST 不友好）
        json = await fetchJson(`${ep}?data=${encodeURIComponent(query)}`, {
          method: 'GET',
          headers: { 'User-Agent': USER_AGENT },
        }, 20000);
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!json) throw new Error(`OpenStreetMap 查询失败（${lastErr && lastErr.message}），请稍后再试`);
    pois = parseOverpass(json, { lat, lng });
    overpassCache.set(cacheKey, { at: Date.now(), pois });
    if (overpassCache.size > 200) overpassCache.clear();
  }
  return filterByKeyword(pois, keyword);
}

/* ---------------- 评论（本站自有） ---------------- */
function loadComments() {
  try {
    const raw = fs.readFileSync(COMMENTS_FILE, 'utf8');
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}
function saveComments(list) {
  fs.mkdirSync(path.dirname(COMMENTS_FILE), { recursive: true });
  const tmp = COMMENTS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, COMMENTS_FILE);
}
let comments = loadComments();

function validateComment(input) {
  const poiId = str(input && input.poiId);
  const nickname = str(input && input.nickname) || '匿名食客';
  const text = str(input && input.text);
  const stars = Number(input && input.stars);
  if (!poiId || poiId.length > 80) return { error: '缺少店铺标识' };
  if (nickname.length > 20) return { error: '昵称最多 20 字' };
  if (!text) return { error: '评论内容不能为空' };
  if (text.length > 500) return { error: '评论最多 500 字' };
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) return { error: '星级必须是 1-5 的整数' };
  return { value: { poiId, nickname, text, stars } };
}
// 简单限流：同一 IP 10 分钟最多 5 条
const postLog = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (postLog.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  postLog.set(ip, arr);
  return arr.length >= 5;
}
function publicComment(c) {
  return {
    poiId: c.poiId,
    nickname: escapeHtml(c.nickname),
    text: escapeHtml(c.text),
    stars: c.stars,
    createdAt: c.createdAt,
  };
}

/* ---------------- 小红书数据层（付费第三方，key 只在服务端环境变量） ----------------
 * XHS_PROVIDER=everyinfra|tikhub|okdata（默认 everyinfra）
 * XHS_API_KEY、XHS_DAILY_BUDGET_USD（默认 1）、XHS_CACHE_DAYS（默认 7）
 * 成本控制：同店名+城市缓存数天（内存+文件），命中零调用；按单价估算当日花费，
 * 超预算当天不再调用；前端只在用户点开某家店时才请求。无 key 时返回未配置状态。
 * 只展示标题+正文摘录并链回原笔记，不整篇转载。
 */
const XHS_PROVIDERS = {
  everyinfra: { priceUsd: 0.005556, label: 'EveryInfra' },
  tikhub: { priceUsd: 0.01, label: 'TikHub' },
  okdata: { priceUsd: 0.045, label: 'okdata' },
};

function parseCount(v) {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : null;
  const s = String(v).trim().replace(/,/g, '');
  const m = s.match(/^([\d.]+)\s*(万|w|k)?$/i);
  if (!m) return null;
  let n = parseFloat(m[1]);
  if (m[2] === '万' || /^w$/i.test(m[2] || '')) n *= 10000;
  else if (/^k$/i.test(m[2] || '')) n *= 1000;
  return Math.round(n);
}
function pick(obj, paths) {
  for (const p of paths) {
    let cur = obj;
    for (const k of p.split('.')) {
      if (cur == null || typeof cur !== 'object') { cur = undefined; break; }
      cur = cur[k];
    }
    if (cur !== undefined && cur !== null && cur !== '') return cur;
  }
  return undefined;
}
function extractItems(json) {
  const candidates = [
    json && json.data && json.data.items,
    json && json.data && json.data.notes,
    json && json.data && json.data.data && json.data.data.items,
    json && json.data,
    json && json.items,
    json && json.notes,
    json && json.result && json.result.items,
    json,
  ];
  for (const c of candidates) {
    if (Array.isArray(c) && c.length && typeof c[0] === 'object') return c;
  }
  // 兜底：深搜第一个对象数组
  const seen = new Set();
  const walk = (v, depth) => {
    if (!v || typeof v !== 'object' || depth > 5 || seen.has(v)) return null;
    seen.add(v);
    if (Array.isArray(v) && v.length && typeof v[0] === 'object') return v;
    for (const val of Object.values(v)) {
      const r = walk(val, depth + 1);
      if (r) return r;
    }
    return null;
  };
  return walk(json, 0) || [];
}
function normalizeXhsNotes(provider, json) {
  return extractItems(json)
    .map((it) => {
      // 有些接口把笔记包在 note_card / note 里
      const n = it.note_card || it.note || it;
      const title = str(pick(n, ['title', 'display_title', 'note_title', 'name']));
      const rawText = str(pick(n, ['desc', 'description', 'content', 'text', 'abstract']));
      if (!title && !rawText) return null;
      const id = str(pick(n, ['id', 'note_id', 'noteId']));
      const xsec = str(pick(n, ['xsec_token', 'xsecToken']));
      let url = str(pick(n, ['url', 'link', 'share_url', 'note_url', 'jump_url']));
      if (!url && id) {
        url = `https://www.xiaohongshu.com/explore/${id}` + (xsec ? `?xsec_token=${encodeURIComponent(xsec)}&xsec_source=pc_search` : '');
      }
      const coverRaw = pick(n, ['cover.url', 'cover_url', 'cover_image', 'image', 'images.0.url', 'image_list.0.url', 'cover.url_default']);
      return {
        title: title || '（无标题）',
        excerpt: rawText.length > 120 ? rawText.slice(0, 120) + '…' : rawText,
        author: str(pick(n, ['user.nickname', 'author.nickname', 'author_name', 'user_name', 'nickname', 'user.name'])),
        likes: parseCount(pick(n, ['liked_count', 'like_count', 'likes', 'interact_info.liked_count', 'likedCount'])),
        collects: parseCount(pick(n, ['collected_count', 'collect_count', 'collects', 'interact_info.collected_count', 'favorite_count'])),
        comments: parseCount(pick(n, ['comment_count', 'comments_count', 'comments', 'interact_info.comment_count'])),
        url,
        cover: typeof coverRaw === 'string' ? coverRaw : '',
      };
    })
    .filter(Boolean)
    .slice(0, 10);
}

const XHS_KEYWORDS = ['好吃', '排队', '招牌', '人均', '避雷', '踩雷', '性价比', '必点', '推荐', '环境', '服务', '便宜'];
function summarizeXhs(notes) {
  const sum = (k) => notes.reduce((s, n) => s + (n[k] || 0), 0);
  const hits = XHS_KEYWORDS
    .map((kw) => ({ kw, count: notes.filter((n) => (n.title + n.excerpt).includes(kw)).length }))
    .filter((h) => h.count > 0)
    .sort((a, b) => b.count - a.count);
  const totalLikes = sum('likes');
  const totalCollects = sum('collects');
  const totalComments = sum('comments');
  let text = `共找到 ${notes.length} 篇相关笔记，合计点赞 ${totalLikes}、收藏 ${totalCollects}、评论 ${totalComments}。`;
  const top = hits.filter((h) => !['避雷', '踩雷'].includes(h.kw)).slice(0, 4);
  if (top.length) text += `常被提到：${top.map((h) => `${h.kw}（${h.count} 篇）`).join('、')}。`;
  const warn = hits.filter((h) => ['避雷', '踩雷'].includes(h.kw));
  if (warn.length) text += `注意：有 ${warn.reduce((s, h) => s + h.count, 0)} 篇提到避雷/踩雷，建议点开原文看看。`;
  return { noteCount: notes.length, totalLikes, totalCollects, totalComments, keywordHits: hits, text };
}

function xhsRequest(provider, apiKey, keyword) {
  const auth = { Authorization: `Bearer ${apiKey}` };
  if (provider === 'tikhub') {
    return {
      url: `https://api.tikhub.io/api/v1/xiaohongshu/app_v2/search_notes?keyword=${encodeURIComponent(keyword)}&page=1`,
      options: { method: 'GET', headers: { ...auth, 'User-Agent': USER_AGENT } },
    };
  }
  if (provider === 'okdata') {
    return {
      url: `https://api.okdata.online/v1/xiaohongshu/search/notes?query=${encodeURIComponent(keyword)}`,
      options: { method: 'GET', headers: { ...auth, 'User-Agent': USER_AGENT } },
    };
  }
  // everyinfra（默认）
  return {
    url: 'https://api.everyinfra.com/api/v1/social',
    options: {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify({ platform: 'xiaohongshu', action: 'search', params: { keyword } }),
    },
  };
}

class XhsService {
  constructor(opts = {}) {
    this.provider = XHS_PROVIDERS[opts.provider] ? opts.provider : 'everyinfra';
    this.apiKey = (opts.apiKey || '').trim();
    this.budgetUsd = opts.budgetUsd != null ? opts.budgetUsd : 1;
    this.cacheDays = opts.cacheDays != null ? opts.cacheDays : 7;
    this.cacheFile = opts.cacheFile || path.join(ROOT, 'data', 'xhs-cache.json');
    this.fetchImpl = opts.fetchImpl || null; // 测试注入 mock
    this.now = opts.now || (() => Date.now());
    this.priceUsd = XHS_PROVIDERS[this.provider].priceUsd;
    this.store = { entries: {}, spend: { date: '', usd: 0 } };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        this.store.entries = parsed.entries || {};
        this.store.spend = parsed.spend || this.store.spend;
      }
    } catch { /* 无缓存文件，从空开始 */ }
  }
  get configured() { return !!this.apiKey; }
  today() { return new Date(this.now()).toISOString().slice(0, 10); }
  spentToday() {
    return this.store.spend.date === this.today() ? this.store.spend.usd : 0;
  }
  persist() {
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      const tmp = this.cacheFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.store));
      fs.renameSync(tmp, this.cacheFile);
    } catch { /* 文件系统只读时退化为纯内存缓存 */ }
  }
  async search(shop, city) {
    if (!this.configured) return { status: 'not_configured' };
    const key = `${this.provider}|${(city || '').trim().toLowerCase()}|${shop.trim().toLowerCase()}`;
    const hit = this.store.entries[key];
    if (hit && this.now() - hit.at < this.cacheDays * 24 * 3600 * 1000) {
      return {
        status: 'ok', cached: true, provider: this.provider,
        providerLabel: XHS_PROVIDERS[this.provider].label,
        fetchedAt: hit.at, notes: hit.notes, summary: summarizeXhs(hit.notes),
        spentTodayUsd: this.spentToday(), budgetUsd: this.budgetUsd,
      };
    }
    if (this.spentToday() + this.priceUsd > this.budgetUsd) {
      return {
        status: 'budget_exceeded', provider: this.provider,
        spentTodayUsd: this.spentToday(), budgetUsd: this.budgetUsd,
        message: `今日小红书数据预算（$${this.budgetUsd}）已用完，明天再来；也可以点下方「去小红书搜」外链直接看。`,
      };
    }
    const keyword = [city, shop].filter(Boolean).join(' ').trim();
    const { url, options } = xhsRequest(this.provider, this.apiKey, keyword);
    let json;
    if (this.fetchImpl) {
      json = await this.fetchImpl(url, options);
    } else {
      json = await fetchJson(url, options, 20000);
    }
    const notes = normalizeXhsNotes(this.provider, json);
    const at = this.now();
    this.store.entries[key] = { at, notes };
    // 清理过期条目，防止文件无限长
    for (const [k, v] of Object.entries(this.store.entries)) {
      if (at - v.at > this.cacheDays * 24 * 3600 * 1000) delete this.store.entries[k];
    }
    const date = this.today();
    if (this.store.spend.date !== date) this.store.spend = { date, usd: 0 };
    this.store.spend.usd = Math.round((this.store.spend.usd + this.priceUsd) * 1e6) / 1e6;
    this.persist();
    return {
      status: 'ok', cached: false, provider: this.provider,
      providerLabel: XHS_PROVIDERS[this.provider].label,
      fetchedAt: at, notes, summary: summarizeXhs(notes),
      spentTodayUsd: this.spentToday(), budgetUsd: this.budgetUsd,
    };
  }
}

const xhs = new XhsService({
  provider: (process.env.XHS_PROVIDER || 'everyinfra').trim().toLowerCase(),
  apiKey: process.env.XHS_API_KEY || '',
  budgetUsd: parseFloat(process.env.XHS_DAILY_BUDGET_USD || '1'),
  cacheDays: parseFloat(process.env.XHS_CACHE_DAYS || '7'),
});
// /api/xhs 限流：同一 IP 每小时最多 60 次（防刷爆第三方余额）
const xhsLog = new Map();
function xhsRateLimited(ip) {
  const now = Date.now();
  const arr = (xhsLog.get(ip) || []).filter((t) => now - t < 3600 * 1000);
  arr.push(now);
  xhsLog.set(ip, arr);
  return arr.length > 60;
}

/* ---------------- 精选推荐种子数据 ----------------
 * data/seed.json：由 Muse 搜索美团/大众点评/小红书公开页面后人工整理更新，
 * 注明来源平台、来源链接与整理日期，不冒充实时数据。初始为空数组，
 * 为空时前端不显示该区块。每条字段：
 * { name, city, district, cuisine, cost, reason,
 *   excerpts: [{ text, source }], sourcePlatform, sourceUrl, curatedAt }
 */
const SEED_FILE = path.join(ROOT, 'data', 'seed.json');
function parseSeed(data) {
  if (!Array.isArray(data)) return [];
  return data
    .map((s) => {
      if (!s || typeof s !== 'object' || !str(s.name)) return null;
      const excerpts = Array.isArray(s.excerpts)
        ? s.excerpts
            .map((e) => (typeof e === 'string'
              ? { text: e.slice(0, 300), source: '' }
              : { text: str(e && e.text).slice(0, 300), source: str(e && e.source) }))
            .filter((e) => e.text)
            .slice(0, 5)
        : [];
      return {
        name: str(s.name),
        city: str(s.city),
        district: str(s.district),
        cuisine: str(s.cuisine),
        cost: num(s.cost),
        rating: num(s.rating),
        reviews: str(s.reviews).slice(0, 60),
        reason: str(s.reason),
        excerpts,
        sourcePlatform: str(s.sourcePlatform),
        sourceUrl: /^https?:\/\//.test(str(s.sourceUrl)) ? str(s.sourceUrl) : '',
        curatedAt: str(s.curatedAt),
      };
    })
    .filter(Boolean)
    .slice(0, 100);
}
function loadSeed() {
  try {
    return parseSeed(JSON.parse(fs.readFileSync(SEED_FILE, 'utf8')));
  } catch {
    return [];
  }
}

/* ---------------- HTTP 服务 ---------------- */
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  try {
    if (pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('ok');
    }

    if (pathname === '/' || pathname === '/index.html') {
      const html = fs.readFileSync(path.join(ROOT, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(html);
    }

    if (pathname === '/api/meta') {
      return sendJson(res, 200, {
        source: AMAP_KEY ? 'amap' : 'osm',
        sourceLabel: AMAP_KEY
          ? '数据源：高德地图周边搜索（评分/人均/特色菜来自高德）'
          : '数据源：OpenStreetMap 真实 POI（无评分/人均，配置 AMAP_KEY 后可显示）',
        xhsConfigured: xhs.configured,
        xhsProvider: xhs.configured ? xhs.provider : null,
      });
    }

    if (pathname === '/api/seed') {
      const seed = loadSeed();
      return sendJson(res, 200, { count: seed.length, seed });
    }

    if (pathname === '/api/search') {
      const lat = num(url.searchParams.get('lat'));
      const lng = num(url.searchParams.get('lng'));
      const city = str(url.searchParams.get('city')).slice(0, 30);
      const keyword = str(url.searchParams.get('keyword')).slice(0, 30);
      let radius = parseInt(url.searchParams.get('radius') || '3000', 10);
      if (![1000, 3000, 5000].includes(radius)) radius = 3000;

      if (AMAP_KEY) {
        if (lat == null && !city) {
          return sendJson(res, 400, { error: '请先定位，或输入城市/商圈再搜索' });
        }
        const pois = await searchAmap({ lat, lng, radius, keyword, city });
        return sendJson(res, 200, { source: 'amap', count: pois.length, pois });
      }
      // 无 key：有坐标直接查；只有城市/商圈时先用 Nominatim 解析成坐标再查
      let centerLat = lat;
      let centerLng = lng;
      let centerLabel = '';
      if (centerLat == null || centerLng == null) {
        if (!city) {
          return sendJson(res, 400, { error: '请输入城市/商圈（如：广州棠东），或点「定位找附近」' });
        }
        const geo = await geocodePlace(city);
        if (!geo) {
          return sendJson(res, 404, { error: `没找到「${city}」这个地方，换个写法试试，如：广州棠东、广州天河` });
        }
        centerLat = geo.lat;
        centerLng = geo.lng;
        centerLabel = geo.displayName;
      }
      const osmPois = await searchOverpass({ lat: centerLat, lng: centerLng, radius, keyword });
      // 广州一带再实时查 OpenRice（真实饭店+人均+招牌菜），排在地图 POI 前面
      let livePois = [];
      const areaText = city || '广州棠东';
      if (/广州|棠东|棠下|车陂|天河|东圃|三溪|员村|黄埔|越秀|海珠|白云|番禺|荔湾/.test(areaText)) {
        try {
          const q = [areaText.replace(/^广州/, ''), keyword].filter(Boolean).join(' ');
          livePois = await searchOpenRice(q || '棠东');
        } catch { livePois = []; }
      }
      const seen = new Set(livePois.map((p) => p.name.replace(/[\s()（）·]/g, '')));
      const pois = [...livePois, ...osmPois.filter((p) => !seen.has(p.name.replace(/[\s()（）·]/g, '')))];
      return sendJson(res, 200, {
        source: livePois.length ? 'openrice+osm' : 'osm',
        count: pois.length, liveCount: livePois.length, pois, centerLabel,
        fetchedAt: new Date().toISOString(),
      });
    }

    if (pathname === '/api/xhs' && req.method === 'GET') {
      const shop = str(url.searchParams.get('shop')).slice(0, 60);
      const city = str(url.searchParams.get('city')).slice(0, 30);
      if (!shop) return sendJson(res, 400, { error: '缺少店名' });
      if (!xhs.configured) return sendJson(res, 200, { status: 'not_configured' });
      const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
      if (xhsRateLimited(ip)) {
        return sendJson(res, 429, { status: 'rate_limited', error: '查得太频繁了，请过一会儿再点开看小红书口碑' });
      }
      try {
        const result = await xhs.search(shop, city);
        return sendJson(res, 200, result);
      } catch (e) {
        return sendJson(res, 502, {
          status: 'error',
          error: `小红书数据服务暂时不可用（${e.message}），可点「去小红书搜」外链直接看`,
        });
      }
    }

    if (pathname === '/api/comments' && req.method === 'GET') {
      const poiId = str(url.searchParams.get('poiId'));
      if (!poiId) return sendJson(res, 400, { error: '缺少 poiId' });
      const list = comments
        .filter((c) => c.poiId === poiId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 100)
        .map(publicComment);
      return sendJson(res, 200, { count: list.length, comments: list });
    }

    if (pathname === '/api/comments/counts' && req.method === 'GET') {
      const ids = str(url.searchParams.get('poiIds')).split(',').filter(Boolean).slice(0, 50);
      const out = {};
      for (const id of ids) {
        const list = comments.filter((c) => c.poiId === id);
        out[id] = {
          count: list.length,
          avg: list.length
            ? Math.round((list.reduce((s, c) => s + c.stars, 0) / list.length) * 10) / 10
            : null,
        };
      }
      return sendJson(res, 200, { counts: out });
    }

    if (pathname === '/api/comments' && req.method === 'POST') {
      const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
      if (rateLimited(ip)) {
        return sendJson(res, 429, { error: '发得太快了，10 分钟内最多 5 条，请稍后再发' });
      }
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 8192) req.destroy();
      });
      req.on('end', () => {
        let input;
        try { input = JSON.parse(body || '{}'); } catch { input = null; }
        const { error, value } = validateComment(input);
        if (error) return sendJson(res, 400, { error });
        const comment = { ...value, createdAt: Date.now() };
        comments.push(comment);
        if (comments.length > 5000) comments = comments.slice(-5000);
        try { saveComments(comments); } catch (e) { /* 容器文件系统只读时仍返回成功但不持久化 */ }
        postLog.get(ip).push(Date.now());
        sendJson(res, 201, { ok: true, comment: publicComment(comment) });
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  } catch (e) {
    sendJson(res, 502, { error: e.message || '服务器出错，请稍后再试' });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`nearby-food listening on :${PORT} (source: ${AMAP_KEY ? 'amap' : 'osm'})`);
  });
}

module.exports = {
  wgs84ToGcj02,
  haversineMeters,
  escapeHtml,
  makeReason,
  parseAmapPois,
  parseOverpass,
  filterByKeyword,
  validateComment,
  normalizeXhsNotes,
  summarizeXhs,
  xhsRequest,
  XhsService,
  XHS_PROVIDERS,
  parseSeed,
};
