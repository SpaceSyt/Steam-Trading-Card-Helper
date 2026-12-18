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

test("multiple thin asks need a gap and supporting depth or recent sales", () => {
  const depth = { lowestSellMinor: 108, highestBuyMinor: 78, sellLevels: [108, 1, 110, 1, 117, 116, 118, 250] };
  assert.equal(calculateAutomaticSellPrice(depth).finalPriceMinor, 116);
  assert.equal(calculateAutomaticSellPrice({ ...depth, sellLevels: [108, 1, 110, 1, 111, 116] }).finalPriceMinor, 107);
  assert.equal(calculateAutomaticSellPrice({ ...depth, sellLevels: [108, 1, 110, 1, 117, 1] }).finalPriceMinor, 107);
  assert.equal(calculateAutomaticSellPrice({ ...depth, volume: 100, medianMinor: 114 }).finalPriceMinor, 107);
  assert.equal(calculateAutomaticSellPrice({ ...depth, volume: 30000, medianMinor: 114 }).finalPriceMinor, 113);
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
