'use strict';
/* 单元测试：node test.js（全部 mock，不发真实请求、不需要任何 key） */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  wgs84ToGcj02, escapeHtml, makeReason, parseAmapPois, parseOverpass,
  filterByKeyword, validateComment, normalizeXhsNotes, summarizeXhs,
  xhsRequest, XhsService, parseSeed,
} = require('./server.js');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log('ok -', name); })
    .catch((e) => { console.error('FAIL -', name); console.error(e); process.exitCode = 1; });
}

(async () => {
  /* ---- WGS84 -> GCJ02 ---- */
  await ok('WGS->GCJ 北京已知点偏移方向与量级', () => {
    // 北京天安门附近 WGS84 (116.404, 39.915)，GCJ02 应向东北偏约 500 米量级
    const g = wgs84ToGcj02(116.404, 39.915);
    assert.ok(g.lng > 116.404 && g.lng < 116.42, `lng=${g.lng}`);
    assert.ok(g.lat > 39.915 && g.lat < 39.925, `lat=${g.lat}`);
  });
  await ok('WGS->GCJ 境外坐标不转换', () => {
    const g = wgs84ToGcj02(139.767, 35.681); // 东京
    assert.strictEqual(g.lng, 139.767);
    assert.strictEqual(g.lat, 35.681);
  });

  /* ---- 高德解析（mock） ---- */
  const amapMock = {
    status: '1',
    pois: [
      {
        id: 'B0FFG123', name: '海底捞火锅(西湖店)', type: '餐饮服务;中餐厅;火锅店',
        address: '延安路98号', cityname: '杭州市', adname: '上城区',
        location: '120.155,30.274', distance: '320', tel: '0571-12345678',
        tag: '毛肚;虾滑;番茄锅',
        biz_ext: { rating: '4.8', cost: '128' },
        photos: [{ url: 'https://example.com/a.jpg' }, { url: 'https://example.com/b.jpg' }],
      },
      {
        id: 'B0FFG456', name: '无名小吃', type: '餐饮服务;快餐厅;快餐厅',
        address: [], cityname: '杭州市', adname: [],
        location: '120.16,30.28', distance: [], tel: [],
        tag: [], biz_ext: [], photos: [],
      },
      { id: 'x', name: '', type: '餐饮服务' }, // 无名应被过滤
    ],
  };
  await ok('高德响应解析：字段齐全的店', () => {
    const pois = parseAmapPois(amapMock);
    assert.strictEqual(pois.length, 2);
    const p = pois[0];
    assert.strictEqual(p.name, '海底捞火锅(西湖店)');
    assert.strictEqual(p.type, '火锅店');
    assert.strictEqual(p.rating, 4.8);
    assert.strictEqual(p.cost, 128);
    assert.strictEqual(p.distance, 320);
    assert.deepStrictEqual(p.tags, ['毛肚', '虾滑', '番茄锅']);
    assert.strictEqual(p.photos.length, 2);
    assert.ok(p.reason.includes('4.8'));
  });
  await ok('高德响应解析：空字段（[]）留空不填假值', () => {
    const p = parseAmapPois(amapMock)[1];
    assert.strictEqual(p.address, '');
    assert.strictEqual(p.rating, null);
    assert.strictEqual(p.cost, null);
    assert.strictEqual(p.distance, null);
    assert.deepStrictEqual(p.tags, []);
  });

  /* ---- Overpass 解析（mock） ---- */
  const overpassMock = {
    elements: [
      {
        type: 'node', id: 111, lat: 30.275, lon: 120.156,
        tags: { name: '知味观', amenity: 'restaurant', cuisine: 'chinese', 'addr:street': '仁和路', 'addr:housenumber': '83号' },
      },
      {
        type: 'way', id: 222, center: { lat: 30.28, lon: 120.16 },
        tags: { name: '星巴克', amenity: 'cafe', cuisine: 'coffee_shop' },
      },
      { type: 'node', id: 333, lat: 30.27, lon: 120.15, tags: { amenity: 'restaurant' } }, // 无名过滤
    ],
  };
  await ok('Overpass 解析：node/way、无名过滤、无评分人均', () => {
    const pois = parseOverpass(overpassMock, { lat: 30.274, lng: 120.155 });
    assert.strictEqual(pois.length, 2);
    assert.strictEqual(pois[0].name, '知味观');
    assert.strictEqual(pois[0].rating, null);
    assert.strictEqual(pois[0].cost, null);
    assert.ok(pois[0].distance > 0 && pois[0].distance < 1000);
    assert.strictEqual(pois[1].type, '咖啡馆');
    assert.ok(pois[0].address.includes('仁和路'));
  });
  await ok('Overpass 关键词过滤：咖啡只留咖啡馆', () => {
    const pois = parseOverpass(overpassMock, { lat: 30.274, lng: 120.155 });
    const filtered = filterByKeyword(pois, '咖啡');
    assert.strictEqual(filtered.length, 1);
    assert.strictEqual(filtered[0].name, '星巴克');
    assert.strictEqual(filterByKeyword(pois, '').length, 2);
  });

  /* ---- 推荐理由 ---- */
  await ok('推荐理由：按真实字段生成', () => {
    const r = makeReason({ rating: 4.8, distance: 200, cost: 45, tags: ['毛肚'], type: '火锅店' });
    assert.ok(r.includes('4.8') && r.includes('200 米') && r.includes('¥45') && r.includes('毛肚'));
  });
  await ok('推荐理由：无数据时如实说明', () => {
    const r = makeReason({ rating: null, distance: null, cost: null, tags: [], type: '餐厅' });
    assert.ok(r.includes('暂无评分'));
  });

  /* ---- 评论校验与 XSS ---- */
  await ok('评论校验：合法输入通过、昵称缺省', () => {
    const { value, error } = validateComment({ poiId: 'amap-1', stars: 5, text: '好吃' });
    assert.ok(!error);
    assert.strictEqual(value.nickname, '匿名食客');
  });
  await ok('评论校验：非法输入被拒', () => {
    assert.ok(validateComment({ poiId: '', stars: 5, text: 'x' }).error);
    assert.ok(validateComment({ poiId: 'a', stars: 0, text: 'x' }).error);
    assert.ok(validateComment({ poiId: 'a', stars: 6, text: 'x' }).error);
    assert.ok(validateComment({ poiId: 'a', stars: 4.5, text: 'x' }).error);
    assert.ok(validateComment({ poiId: 'a', stars: 5, text: '   ' }).error);
    assert.ok(validateComment({ poiId: 'a', stars: 5, text: 'x'.repeat(501) }).error);
    assert.ok(validateComment({ poiId: 'a', stars: 5, text: 'x', nickname: 'n'.repeat(21) }).error);
  });
  await ok('XSS 转义', () => {
    assert.strictEqual(
      escapeHtml('<script>alert("x")</script>'),
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'
    );
  });

  /* ---- 小红书：三家 mock 归一化 ---- */
  const everyinfraMock = {
    data: {
      items: [
        {
          id: '65abc', title: '杭州这家火锅太好吃了', desc: '招牌毛肚必点，人均120，排队一小时也值',
          user: { nickname: '小吃货' }, liked_count: 1234, collected_count: '2.3万', comment_count: 56,
          cover: { url: 'https://example.com/cover.jpg' }, xsec_token: 'tok123',
        },
        { title: '', desc: '' }, // 空笔记过滤
      ],
    },
  };
  await ok('小红书 EveryInfra mock 归一化', () => {
    const notes = normalizeXhsNotes('everyinfra', everyinfraMock);
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(notes[0].author, '小吃货');
    assert.strictEqual(notes[0].likes, 1234);
    assert.strictEqual(notes[0].collects, 23000);
    assert.ok(notes[0].url.includes('/explore/65abc'));
    assert.ok(notes[0].url.includes('xsec_token=tok123'));
    assert.strictEqual(notes[0].cover, 'https://example.com/cover.jpg');
  });
  const tikhubMock = {
    data: {
      notes: [
        {
          note_card: {
            note_id: '66def', display_title: '避雷！这家店别去', desc: '服务差，踩雷了',
            user: { nickname: '路人甲' },
            interact_info: { liked_count: '888', collected_count: 12, comment_count: 99 },
            cover: { url_default: 'https://example.com/c2.jpg' },
          },
        },
      ],
    },
  };
  await ok('小红书 TikHub mock 归一化（note_card 嵌套）', () => {
    const notes = normalizeXhsNotes('tikhub', tikhubMock);
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(notes[0].title, '避雷！这家店别去');
    assert.strictEqual(notes[0].likes, 888);
    assert.ok(notes[0].url.includes('/explore/66def'));
  });
  const okdataMock = {
    data: {
      items: [
        {
          note_id: '67ghi', title: '人均50吃到撑', content: '性价比超高，推荐',
          author_name: '学生党', like_count: 300, collect_count: 150, comments_count: 20,
          url: 'https://www.xiaohongshu.com/explore/67ghi', cover_url: '',
        },
      ],
    },
  };
  await ok('小红书 okdata mock 归一化', () => {
    const notes = normalizeXhsNotes('okdata', okdataMock);
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(notes[0].author, '学生党');
    assert.strictEqual(notes[0].collects, 150);
    assert.strictEqual(notes[0].url, 'https://www.xiaohongshu.com/explore/67ghi');
  });
  await ok('小红书摘要：计数与关键词命中', () => {
    const notes = [
      ...normalizeXhsNotes('everyinfra', everyinfraMock),
      ...normalizeXhsNotes('tikhub', tikhubMock),
    ];
    const s = summarizeXhs(notes);
    assert.strictEqual(s.noteCount, 2);
    assert.strictEqual(s.totalLikes, 1234 + 888);
    assert.ok(s.keywordHits.some((h) => h.kw === '好吃' && h.count === 1));
    assert.ok(s.text.includes('避雷'));
  });
  await ok('小红书请求构造：三家 URL/方法/鉴权头', () => {
    const e = xhsRequest('everyinfra', 'KEY', '杭州 海底捞');
    assert.strictEqual(e.url, 'https://api.everyinfra.com/api/v1/social');
    assert.strictEqual(e.options.method, 'POST');
    assert.strictEqual(e.options.headers.Authorization, 'Bearer KEY');
    assert.deepStrictEqual(JSON.parse(e.options.body), {
      platform: 'xiaohongshu', action: 'search', params: { keyword: '杭州 海底捞' },
    });
    const t = xhsRequest('tikhub', 'KEY', '杭州 海底捞');
    assert.ok(t.url.startsWith('https://api.tikhub.io/api/v1/xiaohongshu/app_v2/search_notes?keyword='));
    assert.ok(t.url.includes('page=1'));
    const o = xhsRequest('okdata', 'KEY', '杭州 海底捞');
    assert.ok(o.url.startsWith('https://api.okdata.online/v1/xiaohongshu/search/notes?query='));
  });

  /* ---- 小红书：缓存 / 预算 / 无 key（mock fetch 计数） ---- */
  const tmpCache = path.join(os.tmpdir(), `xhs-cache-test-${process.pid}.json`);
  await ok('小红书无 key：返回未配置、不发请求', async () => {
    let calls = 0;
    const svc = new XhsService({
      provider: 'everyinfra', apiKey: '', cacheFile: tmpCache,
      fetchImpl: async () => { calls++; return everyinfraMock; },
    });
    const r = await svc.search('海底捞', '杭州');
    assert.strictEqual(r.status, 'not_configured');
    assert.strictEqual(calls, 0);
  });
  await ok('小红书缓存命中不重复调用 + 花费累计', async () => {
    let calls = 0;
    const svc = new XhsService({
      provider: 'everyinfra', apiKey: 'test-key', budgetUsd: 1, cacheDays: 7,
      cacheFile: tmpCache,
      fetchImpl: async () => { calls++; return everyinfraMock; },
    });
    const r1 = await svc.search('海底捞', '杭州');
    assert.strictEqual(r1.status, 'ok');
    assert.strictEqual(r1.cached, false);
    assert.strictEqual(calls, 1);
    const r2 = await svc.search('海底捞', '杭州');
    assert.strictEqual(r2.cached, true);
    assert.strictEqual(calls, 1); // 命中缓存零调用
    assert.ok(Math.abs(r2.spentTodayUsd - 0.005556) < 1e-9);
    // 新实例从文件读缓存，仍不调用
    const svc2 = new XhsService({
      provider: 'everyinfra', apiKey: 'test-key', budgetUsd: 1, cacheDays: 7,
      cacheFile: tmpCache,
      fetchImpl: async () => { calls++; return everyinfraMock; },
    });
    const r3 = await svc2.search('海底捞', '杭州');
    assert.strictEqual(r3.cached, true);
    assert.strictEqual(calls, 1);
  });
  await ok('小红书预算上限拦截', async () => {
    let calls = 0;
    const svc = new XhsService({
      provider: 'okdata', apiKey: 'test-key', budgetUsd: 0.05, cacheDays: 7,
      cacheFile: path.join(os.tmpdir(), `xhs-cache-budget-${process.pid}.json`),
      fetchImpl: async () => { calls++; return okdataMock; },
    });
    const r1 = await svc.search('店A', '杭州'); // $0.045，花掉
    assert.strictEqual(r1.status, 'ok');
    const r2 = await svc.search('店B', '杭州'); // 再花 $0.045 将超 $0.05，拦截
    assert.strictEqual(r2.status, 'budget_exceeded');
    assert.strictEqual(calls, 1);
    const r3 = await svc.search('店A', '杭州'); // 缓存命中不受预算影响
    assert.strictEqual(r3.status, 'ok');
    assert.strictEqual(r3.cached, true);
  });

  /* ---- 精选推荐种子数据 ---- */
  await ok('seed 空状态：空数组/非法输入返回空', () => {
    assert.deepStrictEqual(parseSeed([]), []);
    assert.deepStrictEqual(parseSeed(null), []);
    assert.deepStrictEqual(parseSeed({}), []);
    assert.deepStrictEqual(parseSeed([{ city: '杭州' }]), []); // 无店名过滤
  });
  await ok('seed 读取：字段归一化与来源链接校验', () => {
    const seed = parseSeed([{
      name: '某火锅店', city: '杭州', district: '西湖区', cuisine: '火锅', cost: '120',
      reason: '毛肚新鲜', excerpts: [{ text: '排队也值', source: '小红书笔记' }, '人均不高'],
      sourcePlatform: '小红书', sourceUrl: 'https://www.xiaohongshu.com/explore/abc',
      curatedAt: '2026-12-29',
    }, {
      name: '坏链接店', sourceUrl: 'javascript:alert(1)',
    }]);
    assert.strictEqual(seed.length, 2);
    assert.strictEqual(seed[0].cost, 120);
    assert.strictEqual(seed[0].excerpts.length, 2);
    assert.strictEqual(seed[0].excerpts[1].text, '人均不高');
    assert.strictEqual(seed[1].sourceUrl, ''); // 非 http(s) 链接丢弃
  });

  try { fs.unlinkSync(tmpCache); } catch {}
  console.log(`\n${passed} tests passed${process.exitCode ? ' (with failures)' : ''}`);
})();
