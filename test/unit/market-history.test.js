import test from "node:test";
import assert from "node:assert/strict";
import { createCurrencyContext } from "../../src/services/currency.js";
import { fetchWatchQuote, summarizeHistory, winterCard, WINTER_MARKET_END } from "../../src/services/market-history.js";

const now = 1797660000;
const point = (hours, price_median, purchases = 1) => ({ time: now - hours * 3600, price_median, purchases });

test("sparse sales keep the last trade and most recent occurrence of each interval low", () => {
  const s = summarizeHistory([point(10000, 1.2), point(721, 1.7), point(690, 2), point(36, 2), point(12, 3, 5)], false, now);
  assert.equal(s.defaultHours, 720);
  assert.equal(s.last, 300);
  assert.equal(s.lastAt, now - 12 * 3600);
  assert.deepEqual(s.ranges.find(r => r.hours === 720), { hours: 720, short: false, low: 200, high: 300, lowAt: now - 36 * 3600, volume: 7 });
  assert.equal(s.ranges.find(r => r.hours === 2160).low, 170);
  assert.equal(s.ranges.at(-1).volume, 9);
  assert.equal(s.ranges.at(-1).low, 120);
  const stale = summarizeHistory([point(3000, 2)], false, now);
  const month = stale.ranges.find(r => r.hours === 720);
  assert.equal(month.volume, 0);
  assert.equal(month.low, undefined);
  assert.equal(stale.last, 200);
  assert.equal(summarizeHistory([], false, now).last, undefined);
});

test("liquidity only selects the default period, including short event runs and active foils", () => {
  const sparse = summarizeHistory([point(0, 2, 1000)], false, now);
  assert.equal(sparse.defaultHours, 720);
  const hot = summarizeHistory(Array.from({ length: 25 }, (_, i) => point(24 - i, 0.5, 6)), false, now);
  assert.equal(hot.defaultHours, 24);
  assert.deepEqual(hot.ranges.map(r => r.hours), sparse.ranges.map(r => r.hours));
  assert.equal(hot.day, 144);
  assert.equal(hot.ranges[1].volume, 144);
  assert.equal(hot.ranges.at(-1).volume, 150);
  const event = summarizeHistory([point(4, 1, 20), point(3, 1, 25), point(2, 1, 35)], true, now);
  assert.equal(event.defaultHours, 6);
  assert.equal(event.ranges[0].volume, 80);
  assert.equal(event.ranges[1].hours, 6);
  assert.ok(winterCard("5612210-Moonlit Cabin (Foil)"));
  assert.ok(!winterCard("56122100-Moonlit Cabin"));
});

test("long periods keep prices, dates and sales even for liquid items", () => {
  const points = [
    point(8760, 0.3, 8), point(8759, 0.5, 4), point(2160, 2, 2), point(2159, 0.8),
    ...Array.from({ length: 8 }, (_, i) => point(7 - i, 1, 6)),
  ];
  const { ranges } = summarizeHistory(points, false, now);
  assert.deepEqual(ranges.map(r => [r.hours, r.volume]), [
    [6, 36], [24, 48], [168, 48], [720, 48], [2160, 49], [4320, 51], [8760, 55], [0, 63],
  ]);
  assert.deepEqual(ranges.filter(r => r.short).map(r => r.hours), [6, 24]);
  const quarter = ranges.find(r => r.hours === 2160);
  const year = ranges.find(r => r.hours === 8760);
  assert.deepEqual([quarter.low, quarter.high, quarter.lowAt], [80, 100, points[3].time]);
  assert.deepEqual([year.low, year.high, year.lowAt], [50, 200, points[1].time]);
  assert.deepEqual(summarizeHistory(points, true, now).ranges.map(r => r.hours), [3, 6, 12, 24, 168, 720, 0]);
});

test("winter cards leave the market 30 days after the sale closes", () => {
  assert.equal(WINTER_MARKET_END, Date.parse("2027-01-04T10:00:00-08:00") + 30 * 86400000);
});

test("corrupt or unordered history is not treated as an empty market", () => {
  for (const points of [null, [point(0, 1), point(1, 2)], [point(0, 1), point(0, 2)], [point(-2, 1)],
    [point(0, 0)], [point(0, 2, -1)], [null]]) assert.equal(summarizeHistory(points, false, now), undefined);
});

const wallet = createCurrencyContext({ wallet_currency: 23, wallet_market_minimum: 7, wallet_currency_increment: 1 });
const book = {
  eCurrency: 23, amtMinSellOrder: 89, amtMaxBuyOrder: 83, cSellOrders: 56, cBuyOrders: 103,
  rgCompactSellOrders: [89, 1, 99, 1, 102, 1, 103, 53],
  rgCompactBuyOrders: [83, 1, 75, 1, 74, 1, 73, 100],
};

test("watching a card fetches the full series and book concurrently and preserves raw and effective prices", async () => {
  const calls = [];
  const name = "5612210-Moonlit Cabin";
  const time = Math.floor(Date.now() / 1000);
  const history = { ecurrency: 23, prices: [2, 1, 0].map(i => ({ time: time - i * 3600, price_median: 1, purchases: 20 })) };
  const queue = { fetch(url, options) {
    assert.deepEqual(JSON.parse(new URL(url).searchParams.get("qp")), [753, name]);
    assert.equal(options.headers.Range, undefined);
    calls.push(url);
    return { status: 200, data: { data: url.includes("QueryPriceHistory") ? history : { success: true, data: book } } };
  } };
  const pending = fetchWatchQuote(name, queue, wallet);
  assert.equal(calls.length, 2);
  const q = await pending;
  assert.deepEqual([q.bid, q.effectiveBid, q.ask, q.effectiveAsk], [83, 75, 89, 99]);
  assert.deepEqual([q.buy, q.sale, q.net], [76, 98, 83]);
  const refreshed = await fetchWatchQuote(name, queue, wallet, q);
  assert.equal(calls.length, 3);
  assert.equal(refreshed.history, q.history);
  history.ecurrency = 1;
  assert.equal(await fetchWatchQuote(name, queue, wallet), undefined);
});

test("watch quotes use daily volume for multi-level bids and keep the raw bid for sell protection", async () => {
  const depth = { ...book, amtMaxBuyOrder: 88, cBuyOrders: 12, rgCompactBuyOrders: [88, 2, 87, 1, 80, 9],
    cSellOrders: 1, rgCompactSellOrders: [89, 1] };
  const history = { ecurrency: 23, prices: [{ time: Math.floor(Date.now() / 1000), price_median: 0.88, purchases: 4320 }] };
  let reads = 0;
  const queue = { fetch(url) {
    reads++;
    return { status: 200, data: { data: url.includes("QueryPriceHistory") ? history : { success: true, data: depth } } };
  } };
  const original = await fetchWatchQuote("730-Test", queue, wallet);
  const q = await fetchWatchQuote("730-Test", queue, wallet, original, true);
  const restored = await fetchWatchQuote("730-Test", queue, wallet, q, false);
  assert.equal(original.effectiveBid, 88);
  assert.equal(restored.buy, original.buy);
  assert.equal(restored.history, q.history);
  assert.equal(reads, 4);
  assert.deepEqual([q.bid, q.effectiveBid, q.buy, q.sale], [88, 80, 81, 89]);
});

test("watch quotes reserve the fast regular bid rule for regular cards", async () => {
  const depth = { ...book, amtMaxBuyOrder: 101, rgCompactBuyOrders: [101, 1, 99, 2, 98, 20], cBuyOrders: 23,
    amtMinSellOrder: 120, rgCompactSellOrders: [120, 5], cSellOrders: 5 };
  const history = { ecurrency: 23, prices: [{ time: Math.floor(Date.now() / 1000), price_median: 1.1, purchases: 5760 }] };
  const queue = { fetch(url) {
    return { status: 200, data: { data: url.includes("QueryPriceHistory") ? history : { success: true, data: depth } } };
  } };
  const buy = async (name, category) => (await fetchWatchQuote(name, queue, wallet, undefined, true, category)).buy;
  assert.equal(await buy("730-Test", "card"), 100);
  assert.equal(await buy("730-Test (Foil)", "card"), 102);
  assert.equal(await buy("730-Test", "background"), 102);
  const fast = await fetchWatchQuote("730-Test", queue, wallet, undefined, true, "card", 2);
  const save = await fetchWatchQuote("730-Test", queue, wallet, fast, true, "card", -2);
  assert.equal(save.history, fast.history);
  assert.deepEqual([fast.pricingBias, fast.buy, save.pricingBias, save.buy], [2, 102, -2, 98]);
});

test("experimental history uses an attainable fee tier above the buy guard", async () => {
  const depth = { ...book, amtMaxBuyOrder: 170, cBuyOrders: 1, rgCompactBuyOrders: [170, 1],
    amtMinSellOrder: 172, cSellOrders: 1, rgCompactSellOrders: [172, 1] };
  const history = { ecurrency: 23, prices: [{ time: Math.floor(Date.now() / 1000), price_median: 1.72, purchases: 300 }] };
  const q = await fetchWatchQuote("730-Test", { fetch(url) {
    return { status: 200, data: { data: url.includes("QueryPriceHistory") ? history : { success: true, data: depth } } };
  } }, wallet, undefined, true);
  assert.equal(q.sale, 172);
  assert.equal(q.net, 150);
});
test("watch follow quotes use the weighted day median and reuse the same two requests", async () => {
  const time = Math.floor(Date.now() / 1000);
  const history = { ecurrency: 23, prices: [
    { time: time - 36 * 3600, price_median: 0.61, purchases: 7000 },
    { time: time - 3600, price_median: 1, purchases: 5759 },
    { time, price_median: 0.84, purchases: 1 },
  ] };
  const depth = { ...book, amtMaxBuyOrder: 0, cBuyOrders: 0, rgCompactBuyOrders: [],
    amtMinSellOrder: 82, cSellOrders: 4, rgCompactSellOrders: [82, 1, 85, 1, 89, 2] };
  let requests = 0;
  const q = await fetchWatchQuote("730-Test", { fetch(url) {
    requests++;
    return { status: 200, data: { data: url.includes("QueryPriceHistory") ? history : { success: true, data: depth } } };
  } }, wallet, undefined, true);
  assert.equal(requests, 2);
  assert.deepEqual([q.history.day, q.history.medianPriceMajor, q.ask, q.effectiveAsk], [5760, 1, 82, 89]);
});

test("an empty side stays unpriced, an incomplete book is rejected and expired summaries reload", async () => {
  const calls = [];
  const empty = { ...book, amtMaxBuyOrder: 0, rgCompactBuyOrders: [], cBuyOrders: 0 };
  const queue = { fetch(url) {
    calls.push(url);
    return { status: 200, data: { data: url.includes("QueryPriceHistory")
      ? { ecurrency: 23, prices: [] } : { success: true, data: empty } } };
  } };
  const q = await fetchWatchQuote("730-Test", queue, wallet);
  assert.equal(q.ask, 89);
  assert.ok(q.sale && q.net);
  assert.ok(!q.bid && !q.buy);
  assert.equal(q.history.ranges[0].volume, 0);
  q.history.time -= 300001;
  empty.cBuyOrders = 5;
  assert.equal(await fetchWatchQuote("730-Test", queue, wallet, q), undefined);
  assert.equal(calls.length, 4);
});
