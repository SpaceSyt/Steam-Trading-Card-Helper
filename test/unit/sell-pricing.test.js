import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { calculateAutomaticSellPrice, detectBuyOrderWalls, parseCompactBuyOrderLevels } from "../../src/services/order-wall.js";
import { normalizeConfig, getActiveOrderPricingProfile, createAutomaticPricingDraft } from "../../src/config.js";
import { parseMarketOrderDepthFromListingHtml } from "../../src/parsers/market-listing.js";

globalThis.GM_getValue = () => null;
const writes = [];
globalThis.GM_setValue = (key, value) => writes.push([key, value]);
globalThis.window = { location: { href: "https://steamcommunity.com/id/test/badges" } };
globalThis.document = { cookie: "", documentElement: { innerHTML: "" }, getElementById: () => null, querySelector: () => null };
globalThis.unsafeWindow = { g_rgWalletInfo: { wallet_currency: 23, wallet_market_minimum: 1 } };

const { state } = await import("../../src/state.js");
const { setActiveCurrencyContext, getCurrencyContextById } = await import("../../src/services/currency.js");
const { buildSellPlan } = await import("../../src/features/item-actions.js");
const { fetchMarketOrderDepth, fetchHighestBuyPrice } = await import("../../src/services/market-orders.js");
const { getSurplusResultKey } = await import("../../src/features/surplus.js");
const { getBuyerPriceForSellerReceive } = await import("../../src/utils/market-fees.js");
const hash = "123-Test Card";
const wall = [100, 10, 101, 10, 102, 40, 103, 60, 104, 10, 110, 1000];
function html(data, name = hash, appid = 753, history) {
  const queries = [{ queryKey: ["market", "orderbook", appid, name], state: { data } }];
  if (history) queries.push({ queryKey: ["market", "pricehistory", appid, name], state: { data: history } });
  const ctx = { queryData: JSON.stringify({ queries }) };
  return `<script type="application/json" id="valve-ssr-data">${JSON.stringify({ renderContext: ctx })}</script>`;
}
const book = (overrides = {}) => ({ eCurrency: 23, amtMinSellOrder: 100, amtMaxBuyOrder: 90, cSellOrders: 1130, rgCompactSellOrders: wall, rgCompactBuyOrders: [90, 5], cBuyOrders: 5, ...overrides });
const ui = { log() {}, setStatus() {} };
function queue(data, calls = []) {
  return { async fetch(url) { calls.push(url); return { text: html(data), status: 200 }; } };
}

beforeEach(() => {
  unsafeWindow.g_rgWalletInfo = { wallet_currency: 23, wallet_market_minimum: 7, wallet_fee_minimum: 7 };
  state.cfg = normalizeConfig({ sellAutomaticPricingEnabled: true });
  state.sellAutomaticPricingDraft = null;
  state.marketOrderDepths.clear();
  state.highestBuyPrices.clear();
  state.itemCollectionItems = [];
  setActiveCurrencyContext(getCurrencyContextById(23));
  state.surplusResults = [1, 2].map(id => ({ appid: "123", category: "card", marketHashName: hash, cardName: "Test Card", assets: [{ assetid: String(id), amount: 2, selectedAmount: 2, marketable: true }] }));
  state.selectedSurplusResults = new Set(state.surplusResults.map(getSurplusResultKey));
  writes.length = 0;
});

test("sell strategies use the effective lowest ask or nearest sell wall", () => {
  const detection = detectBuyOrderWalls(wall, { sell: true });
  assert.equal(detection.nearestCluster.topPriceMinor, 103);
  assert.equal(detection.nearestCluster.bottomPriceMinor, 102);
  assert.deepEqual(detection.walls.map(level => level.priceMinor), [102, 103]);
  const depth = { lowestSellMinor: 100, highestBuyMinor: 90, sellLevels: wall };
  assert.equal(calculateAutomaticSellPrice(depth, { strategy: "conservative" }).finalPriceMinor, 102);
  assert.equal(calculateAutomaticSellPrice(depth, { strategy: "follow" }).finalPriceMinor, 99);
  assert.equal(calculateAutomaticSellPrice(depth, { strategy: "conservative", strategyRule: { wallAnchor: "previous", noWallOffsetMinor: 0 } }).finalPriceMinor, 101);
});

test("sell isolation, no-wall offsets, minimum and opposite-book guard apply in order", () => {
  const quote = calculateAutomaticSellPrice({ lowestSellMinor: 80, sellLevels: [80, 1, 100, 10, 101, 12, 102, 15] });
  assert.equal(quote.detection.isolation.classification, "isolated-low");
  assert.equal(quote.effectiveLowestSellMinor, 100);
  assert.equal(quote.finalPriceMinor, 99);
  const guarded = calculateAutomaticSellPrice({ lowestSellMinor: 100, highestBuyMinor: 99, sellLevels: [100, 2] }, { strategyRule: { noWallOffsetMinor: -5 } });
  assert.equal(guarded.finalPriceMinor, 100);
  assert.equal(calculateAutomaticSellPrice({ lowestSellMinor: 3, sellLevels: [3, 2] }, { strategy: "follow", minimumPriceMinor: 3 }).finalPriceMinor, 3);
  assert.equal(calculateAutomaticSellPrice({ highestBuyMinor: 90 }), null);
});

const experimentalSell = (depth, options) => calculateAutomaticSellPrice(depth, { ...options, experimentalPricing: true });

test("foil asks need local support or a distinct gap, with stronger backing near the bid", () => {
  const ref = (sellLevels, volume, highestBuyMinor, isFoil = true) => experimentalSell({
    lowestSellMinor: 700, sellLevels, volume, highestBuyMinor, medianMinor: 710,
  }, { isFoil }).effectiveLowestSellMinor;
  const one = [700, 1, 704, 1, 706, 3, 708, 2];
  const two = [700, 1, 701, 1, 709, 1, 710, 1];
  assert.equal(ref(one, 360, 690), 704);
  assert.equal(ref(two, 360, 655), 709);
  assert.equal(ref(one, 360, 690, false), 700);
  assert.equal(ref(two, 360, 655, false), 700);
  assert.equal(ref(two, 287, 655), 700);
  assert.equal(ref(two, 360, 699), 700);
  assert.equal(ref([700, 1, 701, 1, 709, 8, 710, 1], 360, 699), 709);
});

test("regular ask filtering keeps the second level when only the first can clear quickly", () => {
  const ref = (sellLevels, volume, medianMinor, isFoil = false) => experimentalSell({
    sellLevels, lowestSellMinor: sellLevels[0], medianMinor, volume,
  }, { isFoil }).effectiveLowestSellMinor;
  assert.equal(ref([23, 1, 24, 1, 28, 78, 29, 90], 2012, 28), 24);
  assert.equal(ref([23, 1, 24, 1, 28, 78, 29, 90], 2012, 28, true), 28);
  assert.equal(ref([44, 1, 45, 1, 47, 4, 48, 10], 900, 46), 46);
  assert.equal(ref([30, 1, 35, 1, 48, 5, 50, 5], 2149, 47), 47);
  assert.equal(ref([40, 1, 41, 1, 43, 7, 44, 1], 2122, 47), 43);
  assert.equal(ref([100, 1, 102, 1, 103, 45, 104, 12], 24000, 105), 103);
  assert.equal(ref([100, 1, 102, 1, 103, 45, 104, 12], 24000, 105, true), 100);
});

test("slow foil listings and dominant first regular asks are not automatically discarded", () => {
  const regular = { lowestSellMinor: 36, sellLevels: [36, 4, 40, 1, 41, 30, 42, 19], medianMinor: 40, volume: 806 };
  const foil = { lowestSellMinor: 173, sellLevels: [173, 2, 189, 4, 190, 3, 191, 25], medianMinor: 185, volume: 175 };
  assert.equal(experimentalSell(regular, { isFoil: false }).effectiveLowestSellMinor, 36);
  assert.equal(experimentalSell(foil, { isFoil: true }).effectiveLowestSellMinor, 173);
  assert.equal(experimentalSell(foil, { isFoil: false }).effectiveLowestSellMinor, 189);
  for (const depth of [regular, foil]) {
    assert.deepEqual(calculateAutomaticSellPrice(depth, { isFoil: true }), calculateAutomaticSellPrice(depth));
  }
});

test("conservative regular asks can move within the gap without joining another queue", () => {
  const price = (overrides, isFoil = false) => experimentalSell({
    lowestSellMinor: 100, sellLevels: [100, 5, 112, 5, 115, 2], volume: 720, medianMinor: 115, ...overrides,
  }, { isFoil, strategy: "conservative" }).finalPriceMinor;
  assert.equal(price(), 108);
  assert.equal(price({ medianMinor: 105 }), 105);
  assert.equal(price({ volume: 350 }), 100);
  assert.equal(price({}, true), 100);
});

test("follow stays ahead of a large queue after filtering on a coarse currency grid", () => {
  const depth = { lowestSellMinor: 1600, sellLevels: [1600, 2, 1640, 2, 1650, 3432, 1680, 5],
    volume: 60400, medianMinor: 1660 };
  for (const strategy of ["follow", "conservative"]) {
    const quote = experimentalSell(depth, { isFoil: false, incrementMinor: 10, strategy });
    assert.equal(quote.effectiveLowestSellMinor, 1650);
    assert.equal(quote.finalPriceMinor, 1640);
  }
});

test("a conservative ask stays ahead of a large wall after isolating a low listing", () => {
  const depth = { lowestSellMinor: 28, highestBuyMinor: 21, volume: 14400, medianMinor: 30,
    sellLevels: [28, 1, 29, 22441, 30, 26000] };
  const q = experimentalSell(depth, { strategy: "conservative" });
  assert.equal(q.effectiveLowestSellMinor, 29);
  assert.equal(q.finalPriceMinor, 28);
  const previous = experimentalSell(depth, { strategy: "conservative", strategyRule: { wallAnchor: "previous" } });
  assert.equal(previous.finalPriceMinor, 29);
});

test("follow trades only one place for a limited gain, respecting turnover and custom offsets", () => {
  const depth = { lowestSellMinor: 100, highestBuyMinor: 70, volume: 144, medianMinor: 110,
    sellLevels: [100, 1, 104, 2, 108, 9] };
  const price = (changes, options) => experimentalSell({ ...depth, ...changes }, options).finalPriceMinor;
  assert.equal(price(), 102);
  assert.equal(price({ volume: 143 }), 99);
  assert.equal(price({ medianMinor: 101 }), 101);
  assert.equal(price({ sellLevels: [100, 2, 104, 2, 108, 9] }), 99);
  assert.equal(price({}, { strategyRule: { noWallOffsetMinor: -2 } }), 98);
  assert.equal(price({}, { adjustmentMinor: -2 }), 97);
});

test("switching algorithms reuses the book and rebuilds the sale plan with fees", async () => {
  const data = book({ cSellOrders: 12, rgCompactSellOrders: [100, 1, 104, 2, 108, 9] });
  const history = { ecurrency: 23, prices: [{ time: Math.floor(Date.now() / 1000), purchases: 144, price_median: 1.1 }] };
  let reads = 0;
  const listing = { async fetch() { reads++; return { status: 200, text: html(data, hash, 753, history) }; } };
  state.cfg.surplusSellPriceSource = "follow";
  state.cfg.surplusIncludeFoil = true;
  for (const [experimentalPricing, isFoil, expected] of [[false, false, 99], [true, false, 103], [true, true, 102], [false, true, 99]]) {
    state.cfg.experimentalPricing = experimentalPricing;
    for (const row of state.surplusResults) row.isFoil = isFoil;
    state.selectedSurplusResults = new Set(state.surplusResults.map(getSurplusResultKey));
    const { plan: [sale] } = await buildSellPlan("card", ui, listing);
    assert.equal(sale.unitBuyerCents, expected);
    assert.equal(sale.unitBuyerCents, getBuyerPriceForSellerReceive(sale.sellerReceiveCents, state.currencyContext));
  }
  assert.equal(reads, 1);
});

test("sale preferences use attainable fee tiers and reuse the same listing response", async () => {
  const data = book({ cSellOrders: 35, rgCompactSellOrders: [100, 13, 102, 7, 105, 15] });
  const history = { ecurrency: 23, prices: [{ time: Math.floor(Date.now() / 1000), purchases: 1440, price_median: 0.99 }] };
  let reads = 0;
  const listing = { async fetch() { reads++; return { status: 200, text: html(data, hash, 753, history) }; } };
  Object.assign(state.cfg, { experimentalPricing: true, surplusSellPriceSource: "conservative" });
  const received = [];
  for (const pricingBias of [-2, -1, 0, 1, 2]) {
    state.cfg.pricingBias = pricingBias;
    const { plan: [sale] } = await buildSellPlan("card", ui, listing);
    assert.equal(sale.unitBuyerCents, getBuyerPriceForSellerReceive(sale.sellerReceiveCents, state.currencyContext));
    assert.ok(sale.unitBuyerCents > data.amtMaxBuyOrder);
    received.push(sale.sellerReceiveCents);
  }
  assert.equal(reads, 1);
  assert.deepEqual(received, [...received].sort((a, b) => b - a));
  assert.ok(received[0] > received[2] && received[2] > received[4]);
});

test("a fee gap below the first ask is not a position behind it", async () => {
  const data = book({
    amtMinSellOrder: 171, amtMaxBuyOrder: 166, rgCompactBuyOrders: [166, 5],
    cSellOrders: 191, rgCompactSellOrders: [171, 1, 176, 40, 178, 150],
  });
  const history = { ecurrency: 23, prices: [{ time: Math.floor(Date.now() / 1000), purchases: 144, price_median: 1.76 }] };
  Object.assign(state.cfg, { experimentalPricing: true, surplusSellPriceSource: "conservative" });
  const { plan: [sale] } = await buildSellPlan("card", ui, {
    async fetch() { return { status: 200, text: html(data, hash, 753, history) }; },
  });
  assert.equal(sale.targetBuyerCents, 171);
  assert.equal(sale.unitBuyerCents, 170);
});

test("multiple thin asks need a gap and supporting depth or recent sales", () => {
  const depth = { lowestSellMinor: 108, highestBuyMinor: 78, sellLevels: [108, 1, 110, 1, 117, 116, 118, 250] };
  assert.equal(calculateAutomaticSellPrice(depth).finalPriceMinor, 116);
  assert.equal(calculateAutomaticSellPrice({ ...depth, sellLevels: [108, 1, 110, 1, 111, 116] }).finalPriceMinor, 107);
  assert.equal(calculateAutomaticSellPrice({ ...depth, sellLevels: [108, 1, 110, 1, 117, 1] }).finalPriceMinor, 107);
  assert.equal(calculateAutomaticSellPrice({ ...depth, volume: 100, medianMinor: 114 }).finalPriceMinor, 107);
  const discounted = { ...depth, volume: 100, medianMinor: 125 };
  assert.equal(calculateAutomaticSellPrice(discounted).finalPriceMinor, 107);
  assert.equal(experimentalSell(discounted).effectiveLowestSellMinor, 117);
  assert.equal(experimentalSell({ ...depth, volume: 100, medianMinor: 114,
    sellLevels: [108, 1, 110, 1, 117, 6] }).finalPriceMinor, 107);
  assert.equal(calculateAutomaticSellPrice({ ...depth, volume: 30000, medianMinor: 114 }).finalPriceMinor, 113);
});

test("two discounted asks can clear on recent volume without a large next level", () => {
  const depth = { lowestSellMinor: 82, sellLevels: [82, 1, 85, 1, 89, 2], medianMinor: 100, volume: 5760 };
  const price = overrides => experimentalSell({ ...depth, ...overrides }).effectiveLowestSellMinor;
  assert.equal(price({}), 89);
  assert.equal(price({ volume: 5759 }), 82);
  assert.equal(price({ medianMinor: 94 }), 82);
  assert.equal(price({ medianMinor: null }), 82);
  assert.equal(price({ sellLevels: [82, 1, 85, 1, 86, 2] }), 85);
  assert.equal(price({ sellLevels: [82, 1, 89, 1, 91, 2] }), 89);
  assert.equal(price({ sellLevels: [82, 1, 85, 1, 106, 2] }), 100);
});

test("thin asks above the median need turnover even when the next level is large", () => {
  const depth = { lowestSellMinor: 43, sellLevels: [43, 1, 44, 1, 46, 8], volume: 706 };
  assert.equal(experimentalSell(depth).effectiveLowestSellMinor, 46);
  assert.equal(experimentalSell({ ...depth, medianMinor: 42 }).effectiveLowestSellMinor, 43);
});

test("two small asks below the median can clear on less than one sale per minute", () => {
  const price = (volume, support, medianMinor = 46) => experimentalSell({
    lowestSellMinor: 44, highestBuyMinor: 40, volume, medianMinor,
    sellLevels: [44, 1, 45, 1, 47, support, 48, 10],
  }).effectiveLowestSellMinor;
  assert.equal(price(900, 4), 46);
  assert.equal(price(820, 4), 44);
  assert.equal(price(900, 3), 44);
  assert.equal(price(900, 4, 45), 44);
});

test("a one-tick ask break needs rising support at the median", () => {
  const count = (last, medianMinor) => experimentalSell({
    lowestSellMinor: 61, highestBuyMinor: 58, volume: 10000, medianMinor,
    sellLevels: [61, 1, 62, 1, 63, 3, 64, last],
  }).detection.isolation.isolatedLevels.length;
  assert.equal(count(4, 62), 2);
  assert.equal(count(2, 62), 0);
  assert.equal(count(4, 61), 0);
});

test("a full minute of discounted asks needs a wide recovery toward the median", () => {
  const count = next => experimentalSell({
    lowestSellMinor: 72, highestBuyMinor: 67, volume: 4608, medianMinor: 100,
    sellLevels: [72, 1, 75, 2, next, 2],
  }).detection.isolation.isolatedLevels.length;
  assert.equal(count(94), 2);
  assert.ok(count(89) < 2);
});

test("two adjacent deep levels can support a narrow ask break in a liquid market", () => {
  const quote = (quantity, gap) => experimentalSell({
    lowestSellMinor: 33, highestBuyMinor: 28, volume: 10087, medianMinor: 29,
    sellLevels: [33, 1, 34, 1, 35, 140, 35 + gap, quantity],
  });
  const result = quote(500, 1);
  assert.equal(result.effectiveLowestSellMinor, 35);
  assert.equal(result.detection.isolation.isolatedLevels.length, 2);
  assert.equal(result.detection.bestPriceMinor, 35);
  assert.equal(quote(139, 1).effectiveLowestSellMinor, 33);
  assert.equal(quote(500, 4).effectiveLowestSellMinor, 33);
});

test("slower discounted asks use the in-gap median, preserving the raw sell book", () => {
  const depth = { lowestSellMinor: 35, highestBuyMinor: 27, volume: 1849, medianMinor: 41,
    sellLevels: [35, 1, 36, 1, 44, 2, 50, 1, 54, 3] };
  for (const strategy of ["follow", "conservative"]) {
    const q = experimentalSell(depth, { strategy });
    assert.equal(q.effectiveLowestSellMinor, 41);
    assert.equal(q.detection.isolation.levels[0].priceMinor, 35);
    assert.equal(q.detection.levels[0].priceMinor, 44);
    assert.equal(q.finalPriceMinor, strategy === "follow" ? 40 : 41);
  }
});

test("a lone ask needs nearby supply when the price gap is small", () => {
  const d = { lowestSellMinor: 100, medianMinor: 110, volume: 2880, sellLevels: [100, 1, 101, 4, 102, 10] };
  assert.equal(experimentalSell(d).effectiveLowestSellMinor, 101);
  assert.equal(experimentalSell({ ...d, volume: 0 }).effectiveLowestSellMinor, 100);
  assert.equal(experimentalSell({ ...d, sellLevels: [100, 1, 101, 3, 102, 10] }).effectiveLowestSellMinor, 100);
  assert.equal(experimentalSell({
    lowestSellMinor: 726, highestBuyMinor: 695, medianMinor: 750, volume: 8000,
    sellLevels: [726, 1, 741, 1, 748, 32],
  }).effectiveLowestSellMinor, 726);
});

test("one-tick undercuts require more backing as daily sales slow down", () => {
  const price = (volume, support) => experimentalSell({
    lowestSellMinor: 60, highestBuyMinor: 52, volume, medianMinor: 62,
    sellLevels: [60, 1, 61, support, 62, 45],
  }).effectiveLowestSellMinor;
  assert.equal(price(1440, 4), 61);
  assert.equal(price(720, 4), 60);
  assert.equal(price(720, 7), 60);
  assert.equal(price(720, 8), 61);
  assert.equal(price(360, 100), 60);
});

test("a supported single ask at a clear break can be isolated on a slow book", () => {
  const price = support => experimentalSell({
    lowestSellMinor: 100, highestBuyMinor: 80, volume: 110, medianMinor: 98,
    sellLevels: [100, 1, 104, support, 105, 35],
  }).effectiveLowestSellMinor;
  assert.equal(price(3), 100);
  assert.equal(price(4), 104);
});

test("coarse price steps do not make a persistent queue look like a cheap ask", () => {
  const effective = (sellLevels, volume, medianMinor, incrementMinor = 1) => experimentalSell({
    lowestSellMinor: sellLevels[0], sellLevels, volume, medianMinor,
  }, { incrementMinor }).effectiveLowestSellMinor;
  assert.equal(effective([16, 1, 17, 2, 18, 92], 356, 18), 16);
  assert.equal(effective([9, 8, 11, 1329, 12, 10], 330, 10), 9);
  assert.equal(effective([14, 1, 15, 410, 16, 329], 24149, 15), 15);
  assert.equal(effective([13, 4, 14, 4, 15, 657, 16, 2197], 23210, 15), 15);
  assert.equal(effective([1300, 4, 1400, 4, 1500, 657, 1600, 2197], 23210, 1500, 100), 1500);
});

test("the follow offset does not compound a wide single-ask discount", () => {
  const depth = { lowestSellMinor: 44, highestBuyMinor: 24, sellLevels: [44, 3, 48, 6, 49, 1, 50, 7, 53, 2],
    medianMinor: 41, volume: 1828 };
  assert.equal(experimentalSell(depth).finalPriceMinor, 47);
});

test("conservative pricing avoids large queues before and at the wall", () => {
  const depth = { lowestSellMinor: 101, highestBuyMinor: 98, sellLevels: [101, 97, 102, 5, 103, 644] };
  const quote = volume => calculateAutomaticSellPrice({ ...depth, volume }, { strategy: "conservative" });
  assert.equal(quote(33000).finalPriceMinor, 102);
  assert.equal(quote(12000).finalPriceMinor, 101);
  assert.equal(quote(300000).finalPriceMinor, 103);
  assert.equal(quote(undefined).finalPriceMinor, 103);
});

test("an in-gap median uses only recent same-currency history and fee-valid prices", async () => {
  const calls = [];
  const data = book({ amtMinSellOrder: 74, amtMaxBuyOrder: 71,
    rgCompactSellOrders: [74, 14, 75, 1, 80, 1, 83, 1, 111, 1, 112, 6], cSellOrders: 24 });
  async function price(strategy, currency, hours, orderbook = data) {
    state.marketOrderDepths.clear();
    state.cfg.surplusSellPriceSource = strategy;
    const time = Math.floor(Date.now() / 1000) - hours * 3600;
    const history = { ecurrency: currency, prices: [{ time, purchases: 32000, price_median: 0.94 }] };
    const { plan } = await buildSellPlan("card", ui, { async fetch(url) {
      calls.push(url);
      return { text: html(orderbook, hash, 753, history), status: 200 };
    } });
    return plan[0];
  }
  const follow = await price("follow", 23, 1);
  assert.equal(follow.unitBuyerCents, 93);
  assert.equal(follow.sellerReceiveCents, 79);
  const conservative = await price("conservative", 23, 1);
  assert.equal(conservative.targetBuyerCents, 94);
  assert.equal(conservative.unitBuyerCents, 95);
  assert.equal(conservative.sellerReceiveCents, 80);
  const crowded = { ...data, rgCompactSellOrders: [74, 14, 75, 1, 80, 1, 83, 1, 95, 7] };
  assert.equal((await price("conservative", 23, 1, crowded)).unitBuyerCents, 93);
  assert.equal((await price("follow", 1, 1)).unitBuyerCents, 73);
  assert.equal((await price("follow", 23, 48)).unitBuyerCents, 73);
  assert.equal(calls.length, 5);
});

test("sell depth rejects malformed, unsorted, wrong-item and inconsistent totals without requiring bids", () => {
  assert.equal(parseCompactBuyOrderLevels([101, 1, 100, 2], { sell: true }), null);
  const valid = book({ amtMaxBuyOrder: 0, cBuyOrders: 0, rgCompactBuyOrders: [] });
  assert.equal(parseMarketOrderDepthFromListingHtml(html(valid), hash, { sell: true }).sellLevels.length, 6);
  for (const data of [book({ rgCompactSellOrders: [100, 1, 101] }), book({ amtMinSellOrder: 101 }), book({ cSellOrders: 999 }), book({ rgCompactSellOrders: [100, 1, 99, 2] }), book({ rgCompactSellOrders: [100, -1] }), book({ eCurrency: 0 })]) {
    assert.equal(parseMarketOrderDepthFromListingHtml(html(data), hash, { sell: true }), null);
  }
  assert.equal(parseMarketOrderDepthFromListingHtml(html(valid, "456-Other"), hash, { sell: true }), null);
});

test("sell config is independent, defaults off and preserves manual pricing and temporary drafts", () => {
  const defaults = normalizeConfig({ automaticPricingEnabled: true, automaticBalancedWallAnchor: "top" });
  assert.equal(defaults.surplusSellPriceSource, "lowest");
  assert.equal(defaults.sellConservativeAnchor, "bottom");
  const cfg = normalizeConfig({ sellAutomaticPricingEnabled: true, sellFollowOffset: 0.03, surplusSellPriceSource: "median", surplusSellPriceAdjustment: -0.04 });
  const draft = createAutomaticPricingDraft(cfg, "follow", true);
  draft.noWallOffsetMinor = 8;
  assert.equal(getActiveOrderPricingProfile(cfg, draft, true).strategyRule.noWallOffsetMinor, 8);
  assert.equal(cfg.sellFollowOffset, 0.03);
  assert.equal(cfg.automaticBalancedWallOffset, 0);
  const manual = normalizeConfig({ surplusSellPriceSource: "median", surplusSellPriceAdjustment: -0.04 });
  assert.equal(manual.surplusSellPriceSource, "lowest");
  assert.deepEqual(getActiveOrderPricingProfile(manual, draft, true), { automatic: false, priceSource: "lowest", adjustment: -0.04 });
  assert.equal(normalizeConfig({ sellFollowOffset: "invalid" }).sellFollowOffset, -0.01);
});

test("sell plans deduplicate listing requests, preserve quantities and compute fee-consistent totals", async () => {
  const calls = [];
  const result = await buildSellPlan("card", ui, queue(book(), calls));
  assert.equal(calls.length, 1);
  assert.equal(result.plan.length, 2);
  assert.equal(result.automatic, true);
  for (const item of result.plan) {
    assert.equal(item.basePriceCents, 99);
    assert.equal(item.quantity, 2);
    assert.equal(item.unitBuyerCents, getBuyerPriceForSellerReceive(item.sellerReceiveCents));
    assert.equal(item.totalBuyerCents, item.unitBuyerCents * 2);
    assert.equal(item.totalReceiveCents, item.sellerReceiveCents * 2);
  }
  assert.equal(new Set(writes.map(([key]) => key)).size, writes.length);
});

test("sell plans allow empty bids, skip invalid depth/currency and never fall back to manual price", async () => {
  const noBid = await buildSellPlan("card", ui, queue(book({ amtMaxBuyOrder: 0, cBuyOrders: 0, rgCompactBuyOrders: [] })));
  assert.equal(noBid.plan.length, 2);
  for (const invalid of [book({ eCurrency: 1 }), book({ rgCompactSellOrders: [] }), book({ cSellOrders: 999 })]) {
    state.marketOrderDepths.clear();
    const result = await buildSellPlan("card", ui, queue(invalid));
    assert.equal(result.plan.length, 0);
    assert.ok(result.skipped.failedPrice > 0);
  }
});

test("buy and sell depth caches stay separate for the same item", async () => {
  const calls = [];
  const q = queue(book(), calls);
  assert.ok((await fetchMarketOrderDepth(hash, q)).buyLevels);
  assert.ok((await fetchMarketOrderDepth(hash, q, { sell: true })).sellLevels);
  await fetchMarketOrderDepth(hash, q, { sell: true });
  assert.equal(calls.length, 2);
});

test("quotes expire after five seconds across manual and automatic pricing", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const calls = [];
  const q = queue(book(), calls);
  await fetchMarketOrderDepth(hash, q, { sell: true });
  now += 4999;
  await fetchMarketOrderDepth(hash, q, { sell: true });
  await fetchHighestBuyPrice(hash, q);
  assert.equal(calls.length, 1);
  now++;
  await fetchHighestBuyPrice(hash, q);
  await fetchMarketOrderDepth(hash, q, { sell: true });
  assert.equal(calls.length, 3);
});

test("fee rounding cannot cross the automatic sell buy-order guard", async () => {
  // 22 is not representable: seller 19 costs 21 and seller 20 costs 23.
  unsafeWindow.g_rgWalletInfo = { wallet_currency: 1, wallet_market_minimum: 1, wallet_fee_minimum: 1 };
  setActiveCurrencyContext(getCurrencyContextById(1));
  state.cfg.sellFollowOffset = -1;
  const result = await buildSellPlan("card", ui, queue(book({ eCurrency: 1, amtMinSellOrder: 23, amtMaxBuyOrder: 21, rgCompactSellOrders: [23, 1], cSellOrders: 1 })));
  assert.equal(result.plan[0].targetBuyerCents, 22);
  assert.equal(result.plan[0].unitBuyerCents, 23);
  assert.equal(result.plan[0].sellerReceiveCents, 20);
});

test("a fee-free publisher can list at the item's wallet minimum", async () => {
  unsafeWindow.g_rgWalletInfo = { wallet_currency: 21, wallet_market_minimum: 1, wallet_fee_minimum: 1 };
  setActiveCurrencyContext(unsafeWindow.g_rgWalletInfo);
  state.cfg.surplusSellPriceSource = "highest";
  state.surplusResults[0].publisherFeeRate = "0";
  const data = book({ eCurrency: 21, amtMaxBuyOrder: 2, rgCompactBuyOrders: [2, 5] });
  const { plan } = await buildSellPlan("card", ui, queue(data));
  assert.equal(plan.length, 1);
  assert.equal(plan[0].currencyId, 21);
  assert.equal(plan[0].unitBuyerCents, 2);
  assert.equal(plan[0].sellerReceiveCents, 1);
});

test("highest bid ignores the sell offset and preserves it for other sources", async () => {
  state.cfg.surplusSellPriceSource = "highest";
  state.cfg.surplusSellPriceAdjustment = 0.02;
  const result = await buildSellPlan("card", ui, queue(book()));
  assert.equal(result.automatic, false);
  assert.equal(result.plan[0].basePriceCents, 90);
  assert.equal(result.plan[0].targetBuyerCents, 90);
  state.cfg.surplusSellPriceSource = "lowest";
  assert.equal((await buildSellPlan("card", ui, queue(book()))).plan[0].targetBuyerCents, 102);
});

test("manual listing reuses a fresh matching scan quote and refreshes stale or mismatched quotes", async () => {
  state.cfg.surplusSellPriceSource = "lowest";
  const record = { appid: "753", marketHashName: hash, currencyId: 23, lowestSellMinor: 123, observedAt: Date.now() };
  for (const [overrides, expectedCalls] of [
    [{}, 0], [{ observedAt: Date.now() - 5000 }, 1], [{ observedAt: Date.now() + 60000 }, 1], [{ currencyId: 1 }, 1],
    [{ appid: "730" }, 1], [{ marketHashName: "Other" }, 1], [{ lowestSellMinor: null }, 1],
  ]) {
    state.surplusResults.forEach(row => row.marketRecord = { ...record, ...overrides });
    const calls = [];
    const { plan } = await buildSellPlan("card", ui, queue(book(), calls));
    assert.equal(calls.length, expectedCalls);
    assert.deepEqual(plan.map(row => row.basePriceCents), Array(2).fill(expectedCalls ? 100 : 123));
  }
});

test("new sale settings migrate old modes without opting into instant sale", () => {
  for (const strategy of ["balanced", "aggressive"]) {
    const cfg = normalizeConfig({ configVersion: 34, sellAutomaticPricingEnabled: true, sellAutomaticPriceStrategy: strategy, sellAutomaticBalancedNoWallOffset: 0.01, automaticAggressiveWallAnchor: "bottom" });
    assert.equal(cfg.surplusSellPriceSource, "follow");
    assert.equal(cfg.sellFollowOffset, -0.01);
    assert.equal(Object.hasOwn(cfg, "sellInstantOffset"), false);
    assert.equal(cfg.sellConservativeOffset, 0);
    assert.equal(Object.hasOwn(cfg, "sellAutomaticBalancedNoWallOffset"), false);
    assert.equal(Object.hasOwn(cfg, "automaticAggressiveWallAnchor"), false);
  }
  const cfg = normalizeConfig({ sellAutomaticPricingEnabled: true, sellAutomaticPriceStrategy: "conservative", sellConservativeAnchor: "previous" });
  assert.equal(cfg.surplusSellPriceSource, "conservative");
  assert.equal(cfg.sellConservativeAnchor, "previous");
  assert.equal(normalizeConfig({ sellConservativeAnchor: "top" }).sellConservativeAnchor, "bottom");
});

test("highest bid keeps an isolated high bid and works without asks", async () => {
  state.cfg.surplusSellPriceSource = "highest";
  const calls = [];
  const data = book({ amtMinSellOrder: 0, cSellOrders: 0, rgCompactSellOrders: [], amtMaxBuyOrder: 130, cBuyOrders: 31, rgCompactBuyOrders: [130, 1, 100, 10, 99, 10, 98, 10] });
  const result = await buildSellPlan("card", ui, queue(data, calls));
  assert.equal(calls.length, 1);
  assert.equal(result.plan.length, 2);
  for (const item of result.plan) {
    assert.equal(item.basePriceCents, 130);
    assert.ok(item.unitBuyerCents <= 130);
  }
});

test("direct sale ignores old offsets, uses the top bid without depth and falls back only on an empty bid book", async () => {
  state.cfg = normalizeConfig({ sellAutomaticPricingEnabled: true, sellAutomaticPriceStrategy: "instant",
    sellInstantOffset: 0.5, surplusSellPriceAdjustment: -0.05 });
  assert.equal(state.cfg.surplusSellPriceSource, "highest");
  assert.equal(normalizeConfig({ surplusSellPriceSource: "instant" }).surplusSellPriceSource, "highest");
  assert.equal(Object.hasOwn(state.cfg, "sellInstantOffset"), false);
  const empty = { amtMaxBuyOrder: 0, cBuyOrders: 0, rgCompactBuyOrders: [] };
  for (const [data, expected] of [
    [{ rgCompactBuyOrders: undefined }, 90],
    [empty, 100],
    [{ ...empty, amtMinSellOrder: 0, cSellOrders: 0 }, null],
    [{ ...empty, amtMinSellOrder: undefined }, null],
    [{ ...empty, amtMinSellOrder: 0, cSellOrders: 0, rgCompactSellOrders: [] }, null],
    [{ ...empty, amtMinSellOrder: 125000, cSellOrders: 1, rgCompactSellOrders: [125000, 1] }, 125000],
    [{ ...empty, cSellOrders: 0 }, null],
    [{ ...empty, eCurrency: 1 }, null],
    [{ ...empty, cBuyOrders: undefined }, null],
    [{ ...empty, rgCompactBuyOrders: [90, 1] }, null],
    [{ amtMaxBuyOrder: 20 }, null],
  ]) {
    state.highestBuyPrices.clear();
    const calls = [];
    const result = await buildSellPlan("card", ui, queue(book(data), calls));
    assert.equal(calls.length, 1);
    assert.deepEqual(result.plan.map(item => item.targetBuyerCents), expected ? [expected, expected] : []);
  }
  state.highestBuyPrices.clear();
  await buildSellPlan("card", ui, queue(book(empty)));
  await assert.rejects(fetchHighestBuyPrice(hash, queue(book(empty))), /暂无最高求购价/);
});

test("conservative previous step respects CNY fee gaps and falls back to the effective ask without a wall", async () => {
  state.cfg.surplusSellPriceSource = "conservative";
  state.cfg.sellConservativeAnchor = "previous";
  // CNY: seller 79 => buyer 93; seller 80 => buyer 95. There is no 94 tier.
  const data = book({ amtMinSellOrder: 93, amtMaxBuyOrder: 80, rgCompactSellOrders: [93, 10, 94, 10, 95, 80], cSellOrders: 100 });
  const previous = await buildSellPlan("card", ui, queue(data));
  assert.equal(previous.plan[0].basePriceCents, 94);
  assert.equal(previous.plan[0].unitBuyerCents, 93);
  state.cfg.sellConservativeAnchor = "bottom";
  const bottom = await buildSellPlan("card", ui, queue(data));
  assert.equal(bottom.plan[0].unitBuyerCents, 95);
  const noWall = calculateAutomaticSellPrice({ lowestSellMinor: 80, sellLevels: [80, 1, 100, 10, 101, 12, 102, 15] }, { strategy: "conservative", strategyRule: { wallAnchor: "previous" } });
  assert.equal(noWall.finalPriceMinor, 100);
});

test("game inventories price only selected marketable assets and retry only failed listings", async t => {
  const { RequestQueue } = await import("../../src/request/queue.js");
  const { startGrindScan, getGrindResultKey, getSelectedGrindResults } = await import("../../src/features/grind.js");
  const { submitSelectedProcessingSell, submitSelectedProcessingGems } = await import("../../src/features/item-actions.js");
  const originalDocument = globalThis.document;
  function element() {
    return { appendChild() {}, remove() {}, addEventListener() {}, querySelector(selector) {
      if (selector === '[data-action="confirm"]') return { addEventListener(_, callback) { queueMicrotask(callback); } };
      return element();
    } };
  }
  globalThis.document = { ...originalDocument, body: element(), createElement: element };
  globalThis.location = new URL("https://steamcommunity.com/my/inventory/");
  unsafeWindow.g_sessionID = "session";
  unsafeWindow.g_steamID = "76561198000000000";
  state.processingApp = { appid: 730, name: "CS2", rgContexts: {
    2: { id: "2", asset_count: 2 }, 3: { id: "3", asset_count: 2 },
    16: { id: "16", asset_count: 1, hide_context: true },
  } };
  t.after(() => {
    globalThis.document = originalDocument;
    delete globalThis.location;
    delete unsafeWindow.g_sessionID;
    delete unsafeWindow.g_steamID;
    delete window.fetch;
    state.processingApp = null;
  });
  const paths = [];
  t.mock.method(RequestQueue.prototype, "fetch", async url => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path.startsWith("/inventory/")) {
      const contextid = path.split("/").at(-1);
      return { data: { success: 1, descriptions: [
        { classid: "1", market_hash_name: hash, marketable: 1, tradable: 1 },
        { classid: "2", market_hash_name: "Restricted", marketable: 0 },
      ], assets: [
        { classid: "1", assetid: contextid, amount: "2" }, { classid: "2", assetid: "99", amount: "1" },
      ] } };
    }
    assert.match(path, /^\/market\/listings\/730\//);
    return { text: html(book(), hash, 730) };
  });
  await startGrindScan();
  assert.deepEqual(paths.sort(), ["/inventory/76561198000000000/730/2", "/inventory/76561198000000000/730/3"]);
  const [row] = state.grindResults;
  assert.deepEqual(state.grindResults.map(item => item.quantity), [4]);
  state.selectedGrindResults.add(getGrindResultKey(row));
  const submitted = [];
  window.fetch = async (url, options) => {
    assert.equal(new URL(url).pathname, "/market/sellitem/");
    const { appid, contextid, assetid, amount } = Object.fromEntries(new URLSearchParams(options.body));
    submitted.push([appid, contextid, assetid, amount]);
    return Response.json({ success: submitted.length !== 2, needs_mobile_confirmation: true });
  };
  await submitSelectedProcessingGems();
  assert.deepEqual(submitted, []);
  await submitSelectedProcessingSell();
  assert.equal(row.quantity, 2);
  assert.equal(row.processed, false);
  await submitSelectedProcessingSell();
  assert.equal(row.processed, true);
  assert.equal(row.processedQuantity, 4);
  assert.deepEqual(getSelectedGrindResults(), []);
  await submitSelectedProcessingSell();
  assert.deepEqual(submitted, [["730", "2", "2", "2"], ["730", "3", "3", "2"], ["730", "3", "3", "2"]]);
  assert.equal(paths.length, 3);
  await startGrindScan();
  assert.equal(state.grindResults[0].processedQuantity, 4);
  assert.equal(state.grindResults[0].processed, true);
  assert.equal(paths.length, 5);
});
