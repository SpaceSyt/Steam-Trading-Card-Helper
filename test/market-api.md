# Steam 卡牌市场只读接口

以下接口由 Steam 社区市场网页使用，字段和可用性可能变化。接口示例基于 2026-12-18 的匿名测试，实测价格以美元为主，人民币格式另用模拟响应验证。复测登录态时可直接使用已登录的 Steam 社区页面，无需导出 Cookie、登录令牌或钱包信息。

## 请求速率建议

根据 2026-12-19 的分组测试，批量读取时建议从 **每隔 200 ms 发起一次请求** 开始。下表给出客户端调度建议。Steam 的实际限额、恢复时间和不同接口是否共享额度仍未确定。

| 接口 | 用途 | 登录后建议 | 未登录时的表现 |
| --- | --- | --- | --- |
| `/market/priceoverview/` | 市场报价 | 同一页面共用每分钟 20 次额度 | 未单独验证 |
| `Search` | 批量查询最低卖价 | 不另设每分钟上限 | 可用，也遇到过 429 |
| `QueryPriceHistory`（完整或 Range） | 单卡成交历史 | 不另设每分钟上限 | 两种方式均可用 |
| `/market/orderbook` 的 `Load` | 最高买价和订单深度 | 不另设每分钟上限 | 可用 |
| `QueryDescription` | 物品描述 | 不另设每分钟上限 | 连续查询时遇到 429 |
| `QueryRecentSales` | 全市场最近成交 | 不另设每分钟上限 | 可用 |
| `/market/listings/` | 商品页 | 不另设每分钟上限 | 可用 |
| `/market/pricehistory/` | 旧版成交历史 | 不另设每分钟上限 | 可能首个请求就返回 429，优先用 `QueryPriceHistory` |

未另设上限的接口在登录后的短时测试中没有触发限流。持续扫描或混合调用时仍需控制发送频率。完整和 Range 请求使用同一个 `QueryPriceHistory` 接口，调度时应一起计数。

收到 HTTP 429 后，暂停该组请求。若响应中有 `Retry-After`，按指定时间等待。复测可使用[接口测速脚本](scripts/rate-limit-probe.user.js)，同时暂停其他市场扫描。

## 扫描时怎么选

1. 从徽章页拿游戏 AppID、套卡张数和普通卡或闪卡模式。按预计张数分组，每批至多 100 张。用 Search 获取最低卖价，只有整套报价齐全时才按预算排除。
2. 对入选卡组读取 gamecards 页，核对真实持有量、等级和每张卡的市场物品名。逐张匹配时使用完整的 market_hash_name，不能按搜索结果顺序配对。
3. 对匹配的卡逐张取 QueryPriceHistory。先拿到完整的近期成交窗口，再算成交量和中位价。最高买价和订单深度由需要它们的定价操作查询。
4. 报价或历史无法验证时，走商品页原有查价流程。自动加入黑名单和手动重新查价保留实时查价。不要把缺少历史当成零成交。

## 同源 GET 请求

在 steamcommunity.com 下调用。网页动作使用请求头 `x-valve-request-type: queryAction`。参数 `q` 是动作名，`qp` 是 JSON 参数数组。构造 URL 时编码一次。以下示例只读取数据。

```js
async function query(action, args, path = "/market/actions", headers = {}) {
  const params = new URLSearchParams({ q: action, qp: JSON.stringify(args) });
  const response = await fetch(path + "?" + params, {
    headers: { "x-valve-request-type": "queryAction", ...headers }
  });
  if (!response.ok) throw Error(String(response.status));
  return response;
}

const search = await query("Search", [{
  appid: 753,
  filters: {
    Game: ["app_730", "app_440", "app_570"],
    item_class: ["item_class_2"],
    cardborder: ["cardborder_0"]
  },
  price: { eCurrency: 1 },
  start: 0,
  count: 100
}]);
const { data } = await search.json();
console.log(data.eResult, data.total_count, data.results);

const item = [753, "730-Anarchist"];
const history = await query("QueryPriceHistory", item);
console.log((await history.json()).data.prices.slice(-3));
```

### Search 批量卖价

- 753 是 Steam 社区物品的市场 AppID。游戏由 Game 筛选，多个游戏可同查。普通卡用 cardborder_0，闪卡用 cardborder_1。公开页面可对照 [CS2 普通卡](https://steamcommunity.com/market/search?appid=753&category_Game%5B%5D=app_730&category_item_class%5B%5D=item_class_2&category_cardborder%5B%5D=cardborder_0)。
- 三款游戏一次返回 22 张卡。另一次请求 count=200 时，total_count 为 152，首屏只给了 100 条。若要翻页，start 按已收到的行数递增。扫描器遇到截断就放弃该批的快速判断。
- 同时检查 HTTP 成功、data.eResult 为 1、eCurrency、strHash、asset_description.appid、market_hash_name、commodity 和 cSellOrders。strMinSellSubtotal 是格式化的买方最低支付价，样本中美元出现过 $ 和 US$ 两种写法。cSellOrders 表示在售数量，不能当作成交量。
- 匿名请求指定 eCurrency=23 时实测仍返回 1。只认响应币种与已确认钱包的一致性，不做汇率换算。

### QueryPriceHistory 单卡历史

参数为 `[753, "730-Anarchist"]`。data.ecurrency 是币种，prices 每个点包含秒级时间戳 time、主币单位价格 price_median 和成交数量 purchases。较久的记录与近期记录时间间隔不同。实测传入物品名数组或多组参数对均返回 HTTP 400。未证实 Steam 网页有可按多个物品名读取完整历史的接口。

```js
const partial = await query("QueryPriceHistory", item, "/market/actions", {
  Range: "bytes=0-63,-4096"
});
console.log(partial.status, partial.headers.get("content-type"), await partial.text());
```

这是同一张卡的两个字节区间。实测 Chrome 返回 HTTP 206 和 [multipart/byteranges](https://www.rfc-editor.org/rfc/rfc9110.html#section-14.6)。开头用于核对币种，末尾提供近期成交点。不能把整个 206 响应当作 JSON。

- 校验两个 Content-Range 的总长、偏移、实际长度和结尾。如果服务器返回完整 JSON，直接按完整历史计算。
- 丢弃尾段开头不完整的记录。要求时间递增，并且最早的完整点覆盖到当前时间前 26 小时或更早。这个界限包括 24 小时统计窗口和 2 小时更新延迟。窗口覆盖不足时回退。
- 沿用商品页算法，截止点为“当前时间减 26 小时”和“最新点减 24 小时”两者中较晚者。累加截止点之后的 purchases，按 purchases 加权取各时间段价格的中位数。它是分段统计值的估算，与逐笔成交的中位数可能不同。
- 8 张普通卡和闪卡的配对样本中，分段结果与商品页的币种、成交量和中位价全部一致。Chrome 记录的响应体合计为 35,224 和 1,210,492 字节。单卡请求次数相同，传输量的变化不能直接换算成耗时。商品页的 Range 请求在样本中返回了完整 HTML。

## 其他接口的适用范围

| 入口 | 实测或文档结论 |
| --- | --- |
| [商品页](https://steamcommunity.com/market/listings/753/730-Anarchist) | valve-ssr-data 内的 renderContext.queryData 需再解析一次。按 market、数据类型、753 和物品名定位 description、pricehistory、orderbook。商品页同时提供最高买价。 |
| /market/orderbook，Load | 参数同单卡历史。读 data.success 和 data.data。amtMinSellOrder、amtMaxBuyOrder 是最小币种单位。rgCompactBuyOrders 和 rgCompactSellOrders 用于订单深度。 |
| /market/actions，QueryDescription | 同一物品参数返回描述、classid 等元数据。没有近期成交时间序列。 |
| /market/actions，QueryRecentSales | 空参数数组实测得到 50 条市场最近成交，无法据此计算指定卡组的 24 小时总量。 |
| /market/actions，SearchDescriptions | 直接套用上述 Game 筛选时 HTTP 200，但 eResult 为 8，未得到可用成交记录。 |
| /market/priceoverview/ | 参数 appid、currency、market_hash_name。可取最低价、近期中位价和成交量。重复传两个名称仍只得到一个对象。脚本对这条回退路径共用每分钟 20 次额度。 |
| /market/pricehistory/ | 旧版成交历史登录后可用。匿名请求曾返回 HTTP 400 或 429。 |
| /market/search/render/、/market/itemordershistogram | 旧版搜索在登录和匿名测试中均返回 HTTP 404。旧版订单图表只验证了匿名请求，返回 HTTP 404。 |
| /market/multibuy | 匿名访问跳转登录页。未验证登录后是否提供可用的批量历史。 |
| [Steamworks ISteamEconomy](https://partner.steamgames.com/doc/webapi/ISteamEconomy?l=english#GetMarketPrices) | GetMarketPrices 要求发行商密钥并限服务端使用。GetAssetPrices 也需要密钥，公开文档未说明可取社区逐卡成交历史。 |
| [SteamApis App Price List](https://docs.steamapis.com/items/app-list) | 第三方文档列出 753 的批量价格文件。需要 API 密钥，近期统计窗口随套餐变化，下载涉及重定向和跨域限制。未接入或验证其数据。 |

## 回归检查

用 `node --test test/unit/badge-prices.test.js test/unit/price-card-integration.test.js test/unit/market-history.test.js test/unit/concurrency.test.js` 检查分批、币种、时间窗口、缓存、取消与并发调度。

复测首次扫描时固定卡组、预算、并发和入选比例，清空测试环境的报价与订购缓存。分别记录请求数、传输字节和完成时间。逐卡比对最低卖价、近期中位价和成交量，并核对补全价、整套价与目标等级估算。遇到 429 时停止追加测试请求。
