import test from "node:test";
import assert from "node:assert/strict";
import { createCurrencyContext } from "../../src/services/currency.js";
import { fetchWatchQuote, summarizeHistory, winterCard, WINTER_MARKET_END } from "../../src/services/market-history.js";

const now = 1797660000;
const point = (hours, price_median, purchases = 1) => ({ time: now - hours * 3600, price_median, purchases });

test("sparse sales keep the last trade and most recent occurrence of each interval low", () => {
  const s = summarizeHistory([point(10000, 1.2), point(721, 1.7), point(690, 2), point(36, 2), point(12, 3, 5)], false, now);
  assert.equal(s.liquid, false);
  assert.equal(s.last, 300);
  assert.equal(s.lastAt, now - 12 * 3600);
  assert.deepEqual(s.ranges[0], { hours: 720, low: 200, high: 300, lowAt: now - 36 * 3600, volume: 7 });
  assert.equal(s.ranges[1].low, 170);
  assert.equal(s.ranges.at(-1).volume, 9);
  assert.equal(s.ranges.at(-1).low, 120);
  const stale = summarizeHistory([point(3000, 2)], false, now);
  assert.equal(stale.ranges[0].volume, 0);
  assert.equal(stale.ranges[0].low, undefined);
  assert.equal(stale.last, 200);
  assert.equal(summarizeHistory([], false, now).last, undefined);
});

test("liquidity uses both frequency and quantity, including short event runs and active foils", () => {
  assert.equal(summarizeHistory([point(0, 2, 1000)], false, now).liquid, false);
  const hot = summarizeHistory(Array.from({ length: 25 }, (_, i) => point(24 - i, 0.5, 6)), false, now);
  assert.equal(hot.liquid, true);
  assert.equal(hot.day, 144);
  assert.equal(hot.ranges[1].volume, 144);
  assert.equal(hot.ranges.at(-1).volume, 150);
  const event = summarizeHistory([point(4, 1, 20), point(3, 1, 25), point(2, 1, 35)], true, now);
  assert.equal(event.liquid, true);
  assert.equal(event.ranges[0].volume, 80);
  assert.equal(event.ranges[1].hours, 6);
  assert.ok(winterCard("5612210-Moonlit Cabin (Foil)"));
  assert.ok(!winterCard("56122100-Moonlit Cabin"));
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
  assert.ok(!q.bid && !q.buy);
  assert.equal(q.history.ranges[0].volume, 0);
  q.history.time -= 300001;
  empty.cBuyOrders = 5;
  assert.equal(await fetchWatchQuote("730-Test", queue, wallet, q), undefined);
  assert.equal(calls.length, 4);
});
