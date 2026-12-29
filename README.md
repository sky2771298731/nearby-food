# 附近美食推荐

零依赖 Node.js（>=18）单页网站，可直接部署到 DeployVera 免费容器（单 HTTP 端口、Git 仓库部署、0.5 vCPU / 512MB）。

## 功能

- 定位找附近（浏览器 geolocation）或按城市/商圈搜索；菜系 chips（火锅/烧烤/日料/粤菜/川菜/咖啡/甜品/小吃）、半径 1/3/5km、人均预算筛选、综合/评分/距离/人均排序。
- 每家店：店名、类型、评分、人均、距离、地址、特色菜、照片（有才显示），以及按固定规则根据真实字段生成的「推荐理由」（页面已注明不是用户评价原文）。
- 本站自有评论：每家店可看/写评论（昵称 + 1-5 星 + 文本），服务端校验、限流、XSS 转义。
- 小红书口碑（可选，付费第三方）：点开店卡才查，展示笔记摘录 + 规则生成的口碑摘要，链回原笔记。
- 外部评价跳转：每家店附「去大众点评看评价 / 去美团看 / 去小红书搜」三个站内搜索外链，只跳转、不抓取对方内容。
- 冷启动友好：请求失败自动重试并显示「服务器唤醒中」（免费容器闲置休眠）。

## 数据源与合规说明

本站**不爬取**美团 / 大众点评 / 小红书，也不编造评分和评论。数据只有三条合规路线：

| 路线 | 何时启用 | 有什么 |
|---|---|---|
| 高德地图 Web 服务 | 配置了 `AMAP_KEY` | 周边/关键字餐饮 POI，含评分、人均、特色菜、照片、电话 |
| OpenStreetMap (Overpass) | 未配置 `AMAP_KEY` | 真实餐饮 POI（店名/类型/地址/距离），**无评分/人均，如实不显示**；只能按定位坐标查，不能按城市查 |
| 小红书笔记（付费第三方） | 配置了 `XHS_API_KEY` | 点开店卡时按「城市 店名」搜一页笔记，只展示标题+摘录并链回原笔记 |

- 美团/大众点评/小红书官方开放平台不向个人开放「附近全部商家/笔记搜索+评论」接口，所以这三家只做搜索外链跳转。
- 小红书数据来自第三方数据服务（见下），不是小红书官方接口。只展示摘录、链回原文；使用者应自行确认所选第三方服务与平台条款的合规性，风险自担。
- 浏览器定位是 WGS84 坐标，调高德前服务端已做 WGS84→GCJ02 转换；Overpass 用原始 WGS84。

## 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `PORT` | 否 | 监听端口，默认 3000（DeployVera 会注入） |
| `AMAP_KEY` | 否 | 高德 **Web服务** key（不是 JS API key）。申请：[高德开放平台](https://lbs.amap.com/) 注册 → 控制台 → 应用管理 → 创建应用 → 添加 Key，服务平台选「Web服务」。个人开发者有免费配额。只在服务端使用，不下发前端 |
| `XHS_PROVIDER` | 否 | 小红书第三方：`everyinfra`（默认）/ `tikhub` / `okdata` |
| `XHS_API_KEY` | 否 | 所选第三方的 API key。未配置时小红书区块隐藏、保留外链，不报错。只在服务端使用 |
| `XHS_DAILY_BUDGET_USD` | 否 | 小红书数据每日预算上限（美元，按单价估算），默认 `1`。超了当天不再调用并如实提示 |
| `XHS_CACHE_DAYS` | 否 | 同一家店小红书结果缓存天数，默认 `7`。缓存命中零调用、零花费 |

### 小红书第三方对比（价格为 2026-12 核查时公开报价，下单前请到官网复核）

| 服务 | 单价/次搜索 | 最低充值 | 申请入口 | 备注 |
|---|---|---|---|---|
| EveryInfra | $0.005556 | $10 | https://everyinfra.com | 默认选项；据其文档失败不收费 |
| TikHub | $0.01 | $5（支付宝另有手续费） | https://tikhub.io | 返回结构未实测，解析做了防御式兼容，上线后请用真 key 验证一次 |
| okdata | $0.045 | 以官网为准 | https://okdata.online | 空结果也收费，慎选 |

成本控制（已内置）：同一店名+城市结果缓存 `XHS_CACHE_DAYS` 天（内存 + `data/xhs-cache.json`）；前端只在用户点开某家店时才请求，不逐家自动调用；服务端按单价估算当日花费并执行 `XHS_DAILY_BUDGET_USD` 上限；`/api/xhs` 有 IP 限流（60 次/小时）。以 EveryInfra + $1/天预算计，每天最多约 180 家新店查询，缓存命中不花钱。

## 本地运行

```bash
node server.js            # http://localhost:3000，无 key 时用 OpenStreetMap
AMAP_KEY=你的高德Web服务key node server.js
XHS_PROVIDER=everyinfra XHS_API_KEY=你的key node server.js
node test.js              # 单元测试（全 mock，不需要 key、不发真实请求）
```

## 部署到 DeployVera

1. 把本目录推到一个 Git 仓库（GitHub 等）。
2. DeployVera 控制台新建应用（或改现有应用的仓库），选择该仓库、分支 `main`。
3. 构建命令留空（零依赖，无需 `npm install`）；启动命令 `node server.js`（或 `npm start`）。
4. 端口填 `3000`（应用监听 `process.env.PORT || 3000`）。
5. 在应用的环境变量里按需填 `AMAP_KEY`、`XHS_PROVIDER`、`XHS_API_KEY`、`XHS_DAILY_BUDGET_USD`、`XHS_CACHE_DAYS`。**key 只填在 DeployVera 环境变量里，不要写进代码仓库、不要发聊天明文。**
6. 部署后打开应用地址，点「定位找附近」验证；`/healthz` 应返回 `ok`。

注意：免费容器闲置会休眠，首次打开可能要等几十秒唤醒，前端已做自动重试和「服务器唤醒中」提示。

## 精选推荐种子数据（data/seed.json）

首页「精选推荐」区块的数据来自 `data/seed.json`（`GET /api/seed` 返回）。这批数据**由 Muse 搜索美团/大众点评/小红书公开页面后人工整理更新**，每条注明来源平台、来源链接与整理日期，页面也明确标注「不是实时数据」；评论只摘录短句并注明出处。初始为空数组 `[]`，为空时首页不显示该区块。更新方式：编辑 `data/seed.json` 后提交 Git 重新部署（种子数据随仓库走，不会因容器重建丢失）。

每条格式：

```json
{
  "name": "店名", "city": "杭州", "district": "西湖区", "cuisine": "火锅",
  "cost": 120, "reason": "推荐理由",
  "excerpts": [{ "text": "评论摘录短句", "source": "小红书笔记" }],
  "sourcePlatform": "小红书", "sourceUrl": "https://www.xiaohongshu.com/explore/…",
  "curatedAt": "2026-12-29"
}
```

## 评论与缓存持久化限制

评论存在 `data/comments.json`，小红书缓存与当日花费存在 `data/xhs-cache.json`。**容器重新部署/重建后这两个文件可能丢失**（评论会没、小红书缓存清空后会重新付费查询、当日花费计数清零）。长期运营请接数据库（如外部 Postgres/Redis）或带持久卷的托管；当前实现适合个人/朋友小范围使用。

## 接口一览

- `GET /healthz` → `ok`
- `GET /api/meta` → 当前数据源、小红书是否已配置（不含任何 key）
- `GET /api/seed` → 精选推荐种子数据（为空时前端不显示区块）
- `GET /api/search?lat=&lng=&radius=1000|3000|5000&keyword=` 或 `?city=&keyword=`
- `GET /api/xhs?shop=&city=` → 小红书笔记摘录 + 口碑摘要（未配置/预算用完有明确状态）
- `GET /api/comments?poiId=` / `POST /api/comments` / `GET /api/comments/counts?poiIds=`

## 文件

- `server.js` — 服务端全部逻辑（高德代理 / Overpass / 小红书三适配器+缓存+预算 / 评论）
- `index.html` — 前端单页（中文、移动优先）
- `test.js` — 单元测试（mock）
- `package.json` — `npm start` / `npm test`，零依赖
