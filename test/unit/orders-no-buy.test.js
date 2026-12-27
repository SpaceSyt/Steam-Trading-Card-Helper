import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { billingResponse, listingPage, readOrderMutation } from "../fixtures-public/market/native-buy-order.js";
import { buyOrdersPage } from "../fixtures-public/market/buy-orders-fixture.js";

globalThis.GM_getValue = () => null;
globalThis.GM_setValue = () => {};
globalThis.window = {
  jQuery: null,
  $: null,
  location: { href: "https://steamcommunity.com/id/test/badges" },
};
globalThis.document = {
  cookie: "",
  documentElement: { innerHTML: "" },
  getElementById: () => null,
  querySelector: () => null,
};
globalThis.unsafeWindow = {
  g_rgWalletInfo: {
    wallet_currency: 23,
    wallet_market_minimum: 7,
  },
};

const { state } = await import("../../src/state.js");
const {
  clearActiveCurrencyContext,
  setActiveCurrencyContext,
  getCurrencyContextById,
} = await import(
  "../../src/services/currency.js"
);
const {
  buildBuyOrderPlan,
  loadActiveBuyOrders,
  createLongTermBuyOrder,
  submitBuyOrdersForSelection,
} = await import("../../src/features/orders.js");
const { getCurrencyMarketKey, getOrderWalletRules } = await import("../../src/services/market-orders.js");
const { RequestQueue } = await import("../../src/request/queue.js");

beforeEach(() => {
  unsafeWindow.g_steamID = "76561198000000001";
  unsafeWindow.g_rgWalletInfo = { wallet_currency: 23, wallet_market_minimum: 7 };
  state.cfg.currencyId = 23;
  setActiveCurrencyContext(getCurrencyContextById(23));
});

afterEach(() => {
  state.marketOrderDepths.clear();
  state.highestBuyPrices.clear();
  state.automaticPricingDraft = null;
  state.cfg.currencyId = 23;
  state.cfg.parallelOrderPricingEnabled = false;
  state.cfg.parallelOrderPricingConcurrency = 4;
  delete window.fetch;
});

const MARKET_HASH_NAME = "123-Test Card";
const noBuyOrderHtml = (() => {
  const renderContext = {
    queryData: JSON.stringify({
      queries: [{
        queryKey: ["market", "orderbook", 753, MARKET_HASH_NAME],
        state: { data: { amtMinSellOrder: 32, eCurrency: 23, cBuyOrders: 0 } },
      }],
    }),
  };
  return `<script type="application/json" id="valve-ssr-data">${JSON.stringify({ renderContext })}</script>`;
})();

const selected = [{
  appid: "123",
  gameName: "Test Game",
  level: 0,
  cards: [{
    name: "Test Card",
    marketHashName: MARKET_HASH_NAME,
    owned: 0,
  }],
}];

function makeUi() {
  return {
    queue: {
      fetch: async () => ({ status: 200, text: noBuyOrderHtml, data: null }),
    },
    log: () => {},
    setStatus: () => {},
  };
}

function makeOrderbookHtml(data, marketHashName = MARKET_HASH_NAME) {
  const renderContext = {
    queryData: JSON.stringify({
      queries: [{
        queryKey: ["market", "orderbook", 753, marketHashName],
        state: { data },
      }],
    }),
  };
  return `<script type="application/json" id="valve-ssr-data">${JSON.stringify({ renderContext })}</script>`;
}

test("optional order pricing limits parallel listing requests to the configured concurrency", async () => {
  Object.assign(state.cfg, {
    buyMode: "buy1",
    automaticPricingEnabled: true,
    automaticPriceStrategy: "balanced",
    minimumPriceFallback: true,
    parallelOrderPricingEnabled: true,
    parallelOrderPricingConcurrency: 2,
  });
  const marketHashNames = ["123-Card A", "123-Card B", "123-Card C"];
  const parallelSelection = [{
    appid: "123",
    gameName: "Parallel Test",
    level: 0,
    cards: marketHashNames.map((marketHashName, index) => ({
      name: `Card ${index + 1}`,
      marketHashName,
      owned: 0,
    })),
  }];
  let active = 0;
  let maximumActive = 0;
  let requestCount = 0;
  window.fetch = async url => {
    requestCount++;
    active++;
    maximumActive = Math.max(maximumActive, active);
    await new Promise(resolve => setTimeout(resolve, 10));
    active--;
    const marketHashName = decodeURIComponent(String(url).split("/").pop().split("?")[0]);
    const html = makeOrderbookHtml({
      amtMaxBuyOrder: 45,
      amtMinSellOrder: 60,
      eCurrency: 23,
      cBuyOrders: 10,
      rgCompactBuyOrders: [45, 10],
    }, marketHashName);
    return {
      status: 200,
      ok: true,
      text: async () => html,
    };
  };

  const result = await buildBuyOrderPlan(parallelSelection, new Map(), makeUi());

  assert.equal(requestCount, 3);
  assert.equal(maximumActive, 2);
  assert.equal(result.plan.length, 3);
});

test("automatic ordering reports the original bid and prices from the supported level after a thin group", async () => {
  Object.assign(state.cfg, {
    experimentalPricing: true,
    buyMode: "buy1", automaticPricingEnabled: true, automaticPriceStrategy: "aggressive",
    parallelOrderPricingEnabled: false,
  });
  const ui = makeUi();
  ui.queue.fetch = async () => ({ status: 200, text: makeOrderbookHtml({
    eCurrency: 23, amtMaxBuyOrder: 583, amtMinSellOrder: 600,
    cBuyOrders: 452, rgCompactBuyOrders: [583, 1, 582, 1, 540, 100, 539, 150, 538, 200],
  }) });
  const { plan: [order] } = await buildBuyOrderPlan(selected, new Map(), ui);
  assert.equal(order.isolatedHighPrice, true);
  assert.equal(order.originalHighestBuyCents, 583);
  assert.equal(order.effectiveHighestBuyCents, 540);
  assert.equal(order.basePriceCents, 540);
  assert.equal(order.unitPriceCents, 541);
});

test("automatic orders apply the selected preference to a cached book without changing the reference", async () => {
  const previous = state.cfg;
  state.cfg = { ...previous, experimentalPricing: true, automaticPricingEnabled: true, automaticPriceStrategy: "balanced",
    buyMode: "buy1", parallelOrderPricingEnabled: false };
  const depth = { highestBuyMinor: 100, lowestSellMinor: 110, volume: 1440, currencyId: 23,
    buyLevels: [100, 1000, 99, 17, 98, 10, 97, 50] };
  state.marketOrderDepths.set(getCurrencyMarketKey(MARKET_HASH_NAME), { depth, fetchedAt: Date.now() });
  try {
    for (const [pricingBias, expected] of [[-2, 98], [2, 101], [0, 99]]) {
      state.cfg.pricingBias = pricingBias;
      const { plan: [order] } = await buildBuyOrderPlan(selected, new Map(), makeUi());
      assert.equal(order.effectiveHighestBuyCents, 100);
      assert.equal(order.unitPriceCents, expected);
    }
  } finally {
    state.cfg = previous;
  }
});

test("automatic ordering keeps the unadjusted reference separate from a temporary no-wall offset", async () => {
  setActiveCurrencyContext(getCurrencyContextById(23));
  Object.assign(state.cfg, {
    buyMode: "buy1",
    automaticPricingEnabled: true,
    automaticPriceStrategy: "conservative",
    minimumPriceFallback: true,
  });
  state.automaticPricingDraft = {
    strategy: "conservative",
    wallAnchor: "bottom",
    wallOffsetMinor: 0,
    noWallOffsetMinor: -3,
  };
  const ui = makeUi();
  ui.queue.fetch = async () => ({
    status: 200,
    text: makeOrderbookHtml({
      amtMaxBuyOrder: 45,
      amtMinSellOrder: 60,
      eCurrency: 23,
      cBuyOrders: 42,
      rgCompactBuyOrders: [45, 10, 44, 12, 43, 11, 42, 9],
    }),
    data: null,
  });

  const result = await buildBuyOrderPlan(selected, new Map(), ui);

  assert.equal(result.plan.length, 1);
  assert.equal(result.plan[0].basePriceCents, 45);
  assert.equal(result.plan[0].strategyOffsetCents, -3);
  assert.equal(result.plan[0].unitPriceCents, 42);
});

test("automatic ordering uses the currency minimum when Steam confirms there are no buy orders", async () => {
  setActiveCurrencyContext(getCurrencyContextById(23));
  Object.assign(state.cfg, {
    buyMode: "buy1",
    automaticPricingEnabled: true,
    automaticPriceStrategy: "balanced",
    minimumPriceFallback: true,
  });

  const result = await buildBuyOrderPlan(selected, new Map(), makeUi());

  assert.equal(result.plan.length, 1);
  assert.equal(result.plan[0].basePriceCents, 21);
  assert.equal(result.plan[0].unitPriceCents, 21);
  assert.equal(result.plan[0].minimumPriceFallback, true);
  assert.equal(result.plan[0].minimumFallbackReason, "no-buy-orders");
  assert.equal(result.skipped.minimumPriceFallback, 1);
});

test("manual highest-buy ordering uses the same no-buy minimum fallback", async () => {
  Object.assign(state.cfg, {
    automaticPricingEnabled: false,
    orderPriceSource: "highest",
    priceAdjustment: 0,
    minimumPriceFallback: true,
  });

  const result = await buildBuyOrderPlan(selected, new Map(), makeUi());

  assert.equal(result.plan.length, 1);
  assert.equal(result.plan[0].unitPriceCents, 21);
  assert.equal(result.plan[0].minimumPriceFallback, true);
});

test("disabling the no-buy fallback preserves fail-closed ordering", async () => {
  Object.assign(state.cfg, {
    automaticPricingEnabled: true,
    minimumPriceFallback: false,
  });

  const result = await buildBuyOrderPlan(selected, new Map(), makeUi());

  assert.equal(result.plan.length, 0);
  assert.equal(result.skipped.missingPrice, 1);
  assert.equal(result.skipped.minimumPriceFallback, 0);
});

test("manual ordering uses the market minimum when the scanned price is missing", async () => {
  Object.assign(state.cfg, {
    automaticPricingEnabled: false,
    orderPriceSource: "lowest",
    priceAdjustment: 0,
    minimumPriceFallback: true,
  });

  const result = await buildBuyOrderPlan(selected, new Map(), makeUi());

  assert.equal(result.plan.length, 1);
  assert.equal(result.plan[0].unitPriceCents, 21);
  assert.equal(result.plan[0].minimumFallbackReason, "missing-price");
});

test("automatic ordering fails closed when the pricing request fails", async () => {
  Object.assign(state.cfg, {
    automaticPricingEnabled: true,
    automaticPriceStrategy: "balanced",
    minimumPriceFallback: true,
  });
  state.marketOrderDepths.clear();
  const ui = makeUi();
  ui.queue.fetch = async () => ({ status: 500, text: "", data: null });

  const result = await buildBuyOrderPlan(selected, new Map(), ui);

  assert.equal(result.plan.length, 0);
  assert.equal(result.skipped.missingPrice, 1);
  assert.equal(result.skipped.minimumPriceFallback, 0);
});

test("legacy order-spread markup is not used when SSR orderbook data is missing", async () => {
  Object.assign(state.cfg, {
    automaticPricingEnabled: false,
    orderPriceSource: "highest",
    priceAdjustment: 0,
    minimumPriceFallback: true,
  });
  let requestCount = 0;
  const ui = makeUi();
  ui.queue.fetch = async () => {
    requestCount += 1;
    return {
      status: 200,
      text: "<script>Market_LoadOrderSpread(123456);</script>",
      data: null,
    };
  };

  const result = await buildBuyOrderPlan(selected, new Map(), ui);

  assert.equal(requestCount, 1);
  assert.equal(result.plan.length, 0);
  assert.equal(result.skipped.missingPrice, 1);
});

test("ordering is blocked when neither the wallet nor settings identify a currency", async () => {
  clearActiveCurrencyContext();
  delete unsafeWindow.g_rgWalletInfo;
  state.cfg.currencyId = null;

  await assert.rejects(
    () => buildBuyOrderPlan(selected, new Map(), makeUi()),
    /无法确认 Steam 钱包币种/,
  );
});

test("preview reads wallet rules from the signed-in inventory only when missing", async () => {
  const id = "76561198000000000";
  unsafeWindow.g_steamID = id;
  unsafeWindow.g_rgWalletInfo = { wallet_currency: 21 };
  setActiveCurrencyContext(getCurrencyContextById(21));
  const requests = [];
  const wallet = { wallet_currency: 21, wallet_market_minimum: 2, wallet_fee_minimum: 2, wallet_currency_increment: 1 };
  let inventoryAccount = "";
  const queue = { fetch: async url => {
    requests.push(url);
    const owner = inventoryAccount ? `var g_steamID='${inventoryAccount}';` : "";
    return { text: `<script>${owner}var g_rgWalletInfo=${JSON.stringify(wallet)};</script>` };
  } };
  try {
    await assert.rejects(getOrderWalletRules(queue), /无法确认 Steam 钱包币种/);
    inventoryAccount = "76561198000000001";
    await assert.rejects(getOrderWalletRules(queue), /无法确认 Steam 钱包币种/);
    inventoryAccount = id;
    wallet.wallet_currency = 1;
    await assert.rejects(getOrderWalletRules(queue), /钱包币种已改变/);
    wallet.wallet_currency = 21;
    const rules = await getOrderWalletRules(queue);
    assert.equal(rules.currencyId, 21);
    assert.equal(rules.minimumBuyerMinor, 6);
    assert.equal((await getOrderWalletRules(queue)).currencyId, 21);
    assert.deepEqual(requests, Array(4).fill("https://steamcommunity.com/my/inventory/"));
    setActiveCurrencyContext({ wallet_currency: 999 });
    state.cfg.currencyId = 23;
    await assert.rejects(getOrderWalletRules(queue), /无法确认 Steam 钱包币种/);
    assert.equal(requests.length, 4);
  } finally { delete unsafeWindow.g_steamID; }
});

test("a fresh ambiguous wallet shares the first authenticated read across pricing and order previews", async () => {
  const { initializeCurrencyContext } = await import("../../src/services/currency.js");
  const { getWalletForPricing } = await import("../../src/services/market-wallet.js");
  delete unsafeWindow.g_rgWalletInfo;
  state.cfg.currencyId = null;
  unsafeWindow.g_steamID = "76561198000000000";
  const current = initializeCurrencyContext({ pageText: "$10.00", pageHtml: "", document: {}, configuredCurrencyId: null });
  assert.equal(current.currencyId, null);
  let cacheLoads = 0;
  state.loadOrderCache = currencyId => { cacheLoads++; return [{ appid: "123", currencyId }]; };
  let reads = 0;
  const queue = { fetch: async (url, options) => {
    reads++;
    assert.equal(url, "https://steamcommunity.com/my/inventory/");
    assert.equal(options.cache, "no-store");
    return { text: `<div>var g_rgWalletInfo={"wallet_currency":1};</div><script>g_steamID='${unsafeWindow.g_steamID}'; g_rgWalletInfo={"wallet_currency":21,"wallet_market_minimum":1};</script>` };
  } };
  try {
    const [pricing, order] = await Promise.all([getWalletForPricing(queue), getOrderWalletRules(queue)]);
    assert.equal(pricing.code, "AUD");
    assert.equal(order.minimumBuyerMinor, 3);
    assert.equal(state.currencyContext.currencyId, 21);
    assert.equal((await getWalletForPricing(queue)).currencyId, 21);
    assert.equal(reads, 1);
    assert.equal(cacheLoads, 1);
    assert.deepEqual(state.orderResults, [{ appid: "123", currencyId: 21 }]);
  } finally { delete unsafeWindow.g_steamID; state.orderResults = []; delete state.loadOrderCache; }
});

test("an independent wallet preview can take over a cancelled read only on the same account", async t => {
  const owner = "76561198000000000";
  t.after(() => { delete unsafeWindow.g_steamID; });
  for (const sameAccount of [true, false]) {
    unsafeWindow.g_steamID = owner;
    unsafeWindow.g_rgWalletInfo = { wallet_currency: 21 };
    setActiveCurrencyContext(getCurrencyContextById(21));
    let cancel, reads = 0;
    const first = { fetch: () => new Promise((_resolve, reject) => { cancel = reject; }) };
    const second = { fetch: async () => {
      reads++;
      return { text: `<script>var g_steamID='${owner}';var g_rgWalletInfo={"wallet_currency":21,"wallet_market_minimum":1};</script>` };
    } };
    const result = Promise.allSettled([getOrderWalletRules(first), getOrderWalletRules(second), getOrderWalletRules(second)]);
    if (!sameAccount) unsafeWindow.g_steamID = "76561198000000001";
    cancel({ status: 0, error: "stopped" });
    const [leader, ...others] = await result;
    assert.equal(leader.status, "rejected");
    for (const other of others) {
      assert.equal(other.status, sameAccount ? "fulfilled" : "rejected");
      if (sameAccount) assert.equal(other.value.minimumBuyerMinor, 3);
    }
    assert.equal(reads, Number(sameAccount));
  }
});

test("AUD preview and mock submission keep the wallet and amount", async () => {
  unsafeWindow.g_rgWalletInfo = { wallet_currency: 21, wallet_market_minimum: 1 };
  setActiveCurrencyContext(unsafeWindow.g_rgWalletInfo);
  Object.assign(state.cfg, { buyMode: "buy1", automaticPricingEnabled: false, orderPriceSource: "lowest", priceAdjustment: 0.02 });
  const data = [{ ...selected[0], currencyId: 21, cards: [{ ...selected[0].cards[0], priceSource: "lowest", lowestCents: 123 }] }];
  const { plan } = await buildBuyOrderPlan(data, new Map(), makeUi());
  assert.equal(plan[0].unitPriceCents, 125);
  assert.equal(plan[0].currencyId, 21);
  const requests = [];
  unsafeWindow.g_sessionID = "fixture";
  window.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.pathname.startsWith("/market/listings/")) return new Response(listingPage(753, MARKET_HASH_NAME));
    if (url.searchParams.get("q") === "QueryUserBillingInfo") {
      assert.equal(new Headers(init.headers).get("x-valve-request-type"), "queryAction");
      return billingResponse({ country_code: "AU", wallet_info: { wallet_currency: 21 } });
    }
    requests.push(readOrderMutation(input, init));
    return Response.json({ data: { eResult: 1, buy_orderid: "123" } });
  };
  try {
    const result = await createLongTermBuyOrder(plan[0]);
    assert.equal(result.buy_orderid, "123");
    assert.deepEqual(requests, [{ appid: 753, market_hash_name: MARKET_HASH_NAME, eCurrency: 21,
      quantity: 1, price_total: 125, tradefee_tax: 0, bSaveAddress: false }]);
    unsafeWindow.g_rgWalletInfo.wallet_currency = 1;
    await assert.rejects(createLongTermBuyOrder(plan[0]), /钱包币种已改变/);
    assert.equal(requests.length, 1);
  } finally { delete unsafeWindow.g_sessionID; }
});

test("a CNY wallet with market minimum 7 requires 21 minor units per card even for multiple copies", async t => {
  const posted = [];
  unsafeWindow.g_sessionID = "fixture";
  t.after(() => { delete unsafeWindow.g_sessionID; });
  window.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.searchParams.get("q") === "QueryUserBillingInfo") {
      return billingResponse({ wallet_info: { wallet_currency: 23, wallet_market_minimum: "7", wallet_currency_increment: "1" } });
    }
    if (url.pathname.startsWith("/market/listings/")) return new Response(listingPage(753, MARKET_HASH_NAME));
    posted.push(readOrderMutation(input, init));
    return Response.json({ data: { eResult: 1, buy_orderid: String(posted.length) } });
  };
  for (const [quantity, totalPriceCents, canPlace] of [[1, 10, false], [1, 20, false], [1, 21, true], [2, 40, false], [2, 42, true]]) {
    const order = { marketHashName: MARKET_HASH_NAME, quantity, totalPriceCents, currencyId: 23 };
    if (canPlace) await createLongTermBuyOrder(order);
    else await assert.rejects(createLongTermBuyOrder(order));
  }
  assert.deepEqual(posted.map(order => [order.quantity, order.price_total]), [[1, 21], [2, 42]]);
});

test("a grouped listing buys the requested variant, even when Steam initially selects a different one", async t => {
  const hash = "AK-47 | Redline (Field-Tested)";
  const other = "AK-47 | Redline (Minimal Wear)";
  const posted = [];
  unsafeWindow.g_sessionID = "fixture";
  t.after(() => { delete unsafeWindow.g_sessionID; });
  window.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.searchParams.get("q") === "QueryUserBillingInfo") return billingResponse();
    if (url.pathname.startsWith("/market/listings/")) {
      assert.equal(decodeURIComponent(url.pathname), "/market/listings/730/" + hash);
      return new Response(listingPage(730, hash, { buckets: [other, hash] }));
    }
    posted.push(readOrderMutation(input, init));
    return Response.json({ data: { eResult: 1, buy_orderid: "123" } });
  };
  await createLongTermBuyOrder({ marketAppid: 730, marketHashName: hash, currencyId: 23, totalPriceCents: 1200, quantity: 3 });
  assert.deepEqual(posted, [{ appid: 730, market_hash_name: hash, eCurrency: 23,
    price_total: 1200, quantity: 3, tradefee_tax: 0, bSaveAddress: false }]);
});

test("a temporarily missing listing requires matching item and wallet orderbook evidence", async t => {
  unsafeWindow.g_sessionID = "fixture";
  t.after(() => { delete unsafeWindow.g_sessionID; });
  const item = { marketHashName: MARKET_HASH_NAME, currencyId: 23, totalPriceCents: 30, quantity: 1 };
  for (const scenario of ["match", "other-item", "other-app", "other-currency", "failed-query", "other-error"]) {
    let writes = 0;
    window.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.searchParams.get("q") === "QueryUserBillingInfo") return billingResponse();
      if (!url.pathname.startsWith("/market/listings/")) {
        readOrderMutation(input, init);
        writes++;
        return Response.json({ data: { eResult: 1, buy_orderid: "123" } });
      }
      const description = { appid: 753, market_hash_name: scenario === "other-item" ? "123-Other" : MARKET_HASH_NAME };
      const queries = [
        { queryKey: ["market", "description", 753, MARKET_HASH_NAME], state: { status: "success", data: description } },
        { queryKey: ["market", "orderbook", scenario === "other-app" ? 730 : 753, MARKET_HASH_NAME],
          state: { status: scenario === "failed-query" ? "error" : "success", data: { eCurrency: scenario === "other-currency" ? 1 : 23 } } },
      ];
      const envelope = { UserConfig: { logged_in: true, steamid: unsafeWindow.g_steamID },
        loaderData: [JSON.stringify({ success: false, eResult: scenario === "other-error" ? 2 : 10 })],
        renderContext: { queryData: JSON.stringify({ queries }) } };
      return new Response(`<script id="valve-ssr-data" type="application/json">${JSON.stringify(envelope)}</script>`);
    };
    if (scenario === "match") await createLongTermBuyOrder(item);
    else await assert.rejects(createLongTermBuyOrder(item), /商品规格/);
    assert.equal(writes, scenario === "match" ? 1 : 0, scenario);
  }
});

test("a whole-unit wallet applies its increment before quantity and guards the lowest ask", async () => {
  unsafeWindow.g_rgWalletInfo = { wallet_currency: 8, wallet_market_minimum: 100, wallet_currency_increment: 100 };
  setActiveCurrencyContext(unsafeWindow.g_rgWalletInfo);
  Object.assign(state.cfg, { buyMode: "buy1", automaticPricingEnabled: true, automaticPriceStrategy: "aggressive" });
  state.automaticPricingDraft = { strategy: "aggressive", noWallOffsetMinor: 120, wallOffsetMinor: 120 };
  const ui = makeUi();
  ui.queue.fetch = async () => ({ text: makeOrderbookHtml({ eCurrency: 8, amtMaxBuyOrder: 900, cBuyOrders: 1,
    rgCompactBuyOrders: [900, 1], amtMinSellOrder: 1000 }) });
  const { plan } = await buildBuyOrderPlan(selected, new Map(), ui);
  assert.equal(plan[0].unitPriceCents, 900);
  assert.equal(plan[0].currencyId, 8);
});

test("existing-order parse diagnostics block order planning", async () => {
  const fixtureUrl = new URL(
    "../fixtures-public/market/buy-orders.json",
    import.meta.url,
  );
  const data = JSON.parse(await readFile(fixtureUrl, "utf8"));

  await assert.rejects(
    () => loadActiveBuyOrders({ fetch: async () => ({ text: buyOrdersPage(data) }) }),
    /无法完整解析现有 Steam 订购单（1 项）/,
  );
});

test("buy five sets uses five copies for sale badges in multibuy and order plans", async t => {
  const { openMultibuy } = await import("../../src/features/multibuy.js");
  Object.assign(state.cfg, { buyMode: "buy5", automaticPricingEnabled: false, orderPriceSource: "lowest", priceAdjustment: 0 });
  const card = { ...selected[0].cards[0], owned: 2, priceSource: "lowest", lowestCents: 26 };
  const badge = { ...selected[0], isUnlimitedLevelBadge: true, level: 3, cards: [card] };
  let url;
  window.open = href => (url = new URL(href));
  t.after(() => { delete window.open; });
  openMultibuy(badge);
  assert.deepEqual(url.searchParams.getAll("qty[]"), ["5"]);
  const quantity = async info => (await buildBuyOrderPlan([info], new Map(), makeUi())).plan[0].quantity;
  assert.equal(await quantity(badge), 5);
  assert.equal(await quantity({ ...badge, targetLevel: 4 }), 5);
  assert.equal(await quantity({ ...badge, isFoil: true, level: 0 }), 1);
  state.cfg.buyMode = "complete5";
  assert.equal(await quantity(badge), 3);
  const edited = { ...badge, targetLevel: 12 };
  openMultibuy(edited);
  assert.deepEqual(url.searchParams.getAll("qty[]"), ["7"]);
  assert.equal(await quantity(edited), 7);
  const active = new Map([[MARKET_HASH_NAME, { quantity: 3 }]]);
  assert.equal((await buildBuyOrderPlan([edited], active, makeUi())).plan[0].quantity, 4);
  assert.equal((await buildBuyOrderPlan([{ ...edited, level: 12 }], active, makeUi())).plan.length, 0);
  assert.equal(await quantity({ ...selected[0], cards: [card], targetLevel: 12 }), 3);
});

test("new orders deduct the authenticated remaining quantity and recently submitted units", async t => {
  const { data } = JSON.parse(await readFile(new URL("../fixtures-public/market/buy-orders.json", import.meta.url)));
  const items = data.rgItems.slice(0, 3);
  const active = await loadActiveBuyOrders({ fetch: async () => ({ text: buyOrdersPage({ data: { ...data, rgItems: items, cTotal: items.length } }) }) });
  const hash = "100-Test Card";
  assert.deepEqual([...active], [[hash, { quantity: 3, orderIds: ["10001", "10002"] }]]);
  const key = getCurrencyMarketKey(hash);
  t.after(() => state.pendingOrderQuantities.delete(key));
  Object.assign(state.cfg, { buyMode: "buy5", automaticPricingEnabled: false, orderPriceSource: "lowest", priceAdjustment: 0 });
  const info = [{ ...selected[0], cards: [{ name: "Test", marketHashName: hash, priceSource: "lowest", lowestCents: 26 }] }];
  const plan = async () => (await buildBuyOrderPlan(info, active, makeUi())).plan;
  assert.deepEqual((await plan()).map(item => [item.quantity, item.totalPriceCents]), [[2, 52]]);
  state.pendingOrderQuantities.set(key, { expectedQuantity: 5, createdAt: Date.now() });
  assert.deepEqual(await plan(), []);
});

test("unknown or contradictory buy data never enables the no-buy fallback", async () => {
  for (const automaticPricingEnabled of [true, false]) {
    for (const data of [
      { eCurrency: 23 },
      { eCurrency: 23, cBuyOrders: 10 },
      { eCurrency: 23, cBuyOrders: 10, amtMaxBuyOrder: 0 },
      { eCurrency: 23, cBuyOrders: 0, amtMaxBuyOrder: "invalid" },
      { eCurrency: 23, cBuyOrders: 0, rgCompactBuyOrders: [45, 10] },
      { cBuyOrders: 0 },
      { eCurrency: 1, cBuyOrders: 0 },
    ]) {
      Object.assign(state.cfg, {
        buyMode: "buy1", automaticPricingEnabled, orderPriceSource: "highest",
        automaticPriceStrategy: "aggressive", minimumPriceFallback: true,
      });
      const ui = makeUi();
      ui.queue.fetch = async () => ({ status: 200, text: makeOrderbookHtml(data) });
      const result = await buildBuyOrderPlan(selected, new Map(), ui);
      assert.equal(result.plan.length, 0, JSON.stringify(data));
      assert.equal(result.skipped.minimumPriceFallback, 0);
      assert.equal(result.skipped.missingPrice, 1);
      assert.ok(result.firstPricingError);
    }
  }
});

test("invalid zero-buy evidence never enables the minimum-price fallback", async () => {
  const invalidValues = [
    "", " ", "\t\n", ".", ",", "'", "’", false, true,
    [], [0], [0, 0], {}, { value: 0 }, "invalid", "1e-999", "0x0",
  ];
  const payloads = [
    ...[...invalidValues, null, undefined, 1, -1, "1", "-1", "0.1"].map(cBuyOrders => ({
      eCurrency: 23, cBuyOrders, amtMaxBuyOrder: 0,
    })),
    ...invalidValues.map(amtMaxBuyOrder => ({
      eCurrency: 23, cBuyOrders: 0, amtMaxBuyOrder,
    })),
    ...[null, false, "", {}, [0, 0], [45, 10]].map(rgCompactBuyOrders => ({
      eCurrency: 23, cBuyOrders: 0, amtMaxBuyOrder: 0, rgCompactBuyOrders,
    })),
  ];
  for (const automaticPricingEnabled of [true, false]) {
    Object.assign(state.cfg, {
      buyMode: "buy1", automaticPricingEnabled, orderPriceSource: "highest",
      minimumPriceFallback: true,
    });
    for (const data of payloads) {
      state.highestBuyPrices.clear();
      state.marketOrderDepths.clear();
      const ui = makeUi();
      ui.queue.fetch = async () => ({ status: 200, text: makeOrderbookHtml(data) });
      const result = await buildBuyOrderPlan(selected, new Map(), ui);
      assert.equal(result.skipped.minimumPriceFallback, 0, JSON.stringify(data));
      assert.ok(result.plan.every(item => !item.minimumPriceFallback), JSON.stringify(data));
      // Positive prices retain their existing non-fallback pricing behavior.
      if (!(Number(data.amtMaxBuyOrder) > 0)) {
        assert.equal(result.plan.length, 0, JSON.stringify(data));
        assert.equal(result.skipped.missingPrice, 1);
        assert.ok(result.firstPricingError);
      }
    }
  }
});

test("explicit numeric zeros retain fallback with absent or empty compact depth", async () => {
  const zeros = [0, -0, "0", "00", " 0 ", "+0", "-0", "0.0", ".0", "0.", "0e0", "0e+4"];
  const payloads = [
    ...zeros.map(cBuyOrders => ({ eCurrency: 23, cBuyOrders, amtMaxBuyOrder: 0 })),
    ...[...zeros, null, undefined].map(amtMaxBuyOrder => ({
      eCurrency: 23, cBuyOrders: 0, amtMaxBuyOrder, rgCompactBuyOrders: [],
    })),
  ];
  for (const automaticPricingEnabled of [true, false]) {
    Object.assign(state.cfg, {
      buyMode: "buy1", automaticPricingEnabled, orderPriceSource: "highest",
      minimumPriceFallback: true,
    });
    for (const data of payloads) {
      const ui = makeUi();
      ui.queue.fetch = async () => ({ status: 200, text: makeOrderbookHtml(data) });
      const result = await buildBuyOrderPlan(selected, new Map(), ui);
      assert.equal(result.plan.length, 1, JSON.stringify(data));
      assert.equal(result.plan[0].minimumFallbackReason, "no-buy-orders");
      assert.equal(result.skipped.minimumPriceFallback, 1);
      assert.equal(result.firstPricingError, "");
    }
  }
});

test("real queue HTTP errors preserve status without leaking response bodies", async () => {
  Object.assign(state.cfg, { buyMode: "buy1", automaticPricingEnabled: true, minimumPriceFallback: true });
  for (const status of [429, 500]) {
    const queue = new RequestQueue(state, null, null, {
      fetch: async () => ({ status, ok: false, text: async () => "PRIVATE_RESPONSE_SENTINEL" }),
    });
    const logs = [];
    try {
      const result = await buildBuyOrderPlan(selected, new Map(), { queue, log: text => logs.push(text), setStatus: () => {} });
      assert.equal(result.plan.length, 0);
      assert.equal(result.firstPricingError, `HTTP ${status}`);
      assert.match(logs.join(""), new RegExp(`HTTP ${status}`));
      assert.doesNotMatch(logs.join(""), /object Object|PRIVATE_RESPONSE_SENTINEL/);
    } finally {
      queue.stop();
    }
  }
});

test("empty submission preserves pricing errors and distinguishes missing identity and owned cards", async t => {
  const originalFetch = RequestQueue.prototype.fetch;
  const originalGetElement = document.getElementById;
  const originalResults = state.orderResults;
  const originalSelection = state.selectedOrderResults;
  const status = { textContent: "", style: {} };
  unsafeWindow.g_sessionID = "fixture";
  t.after(() => { delete unsafeWindow.g_sessionID; });
  window.fetch = async input => {
    assert.equal(new URL(input).searchParams.get("q"), "QueryUserBillingInfo");
    return billingResponse();
  };
  let listingRequests = 0;
  document.getElementById = id => id === "stch-order-status" ? status : null;
  RequestQueue.prototype.fetch = async (url, options = {}) => {
    assert.equal(options.method || "GET", "GET");
    if (new URL(url).pathname === "/market/buyorders") return { text: buyOrdersPage({ data: { eResult: 1, cTotal: 0, rgItems: [] } }) };
    assert.ok(url.includes("/market/listings/753/"));
    listingRequests++;
    throw { status: 429, text: "PRIVATE_RESPONSE_SENTINEL" };
  };
  try {
    Object.assign(state.cfg, { buyMode: "complete1", automaticPricingEnabled: true, minimumPriceFallback: true });
    state.selectedOrderResults = new Set(["123_0"]);
    state.orderResults = [{ ...selected[0], cards: [
      selected[0].cards[0],
      { name: "Missing", owned: 0 },
      { name: "Owned", marketHashName: "123-Owned", owned: 1 },
    ] }];
    await submitBuyOrdersForSelection("order");
    assert.equal(listingRequests, 1);
    assert.match(status.textContent, /1 种卡牌缺少市场标识/);
    assert.match(status.textContent, /1 种卡牌无法定价/);
    assert.match(status.textContent, /1 种卡牌在当前模式下无需购买/);
    assert.match(status.textContent, /HTTP 429/);
    assert.doesNotMatch(status.textContent, /object Object|PRIVATE_RESPONSE_SENTINEL|已被订单/);
    assert.equal(state.orderSubmissionRunning, false);
  } finally {
    RequestQueue.prototype.fetch = originalFetch;
    document.getElementById = originalGetElement;
    state.orderResults = originalResults;
    state.selectedOrderResults = originalSelection;
  }
});

test("modern SSR supports order pricing with one listing GET and no fallback", async () => {
  for (const automaticPricingEnabled of [false, true]) {
    Object.assign(state.cfg, {
      buyMode: "buy1", automaticPricingEnabled, orderPriceSource: "highest",
      automaticPriceStrategy: "aggressive", minimumPriceFallback: true,
    });
    state.highestBuyPrices.clear();
    state.marketOrderDepths.clear();
    let requests = 0;
    const ui = makeUi();
    ui.queue.fetch = async (url, options = {}) => {
      requests++;
      assert.equal(options.method || "GET", "GET");
      assert.ok(url.includes(encodeURIComponent(MARKET_HASH_NAME)));
      const text = makeOrderbookHtml({ eCurrency: 23, amtMaxBuyOrder: 45, cBuyOrders: 10, rgCompactBuyOrders: [45, 10] });
      return { status: 200, text };
    };
    const result = await buildBuyOrderPlan(selected, new Map(), ui);
    assert.equal(requests, 1);
    assert.equal(result.plan.length, 1);
    assert.equal(result.skipped.minimumPriceFallback, 0);
    assert.equal(result.firstPricingError, "");
  }
});

test("modern SSR mismatches and incomplete depth never trigger minimum-price fallback", async () => {
  for (const automaticPricingEnabled of [false, true]) {
    for (const kind of ["currency", "item", "truncated", "contradictory-zero", "invalid-zero"]) {
      if (!automaticPricingEnabled && kind === "truncated") continue;
      state.highestBuyPrices.clear();
      state.marketOrderDepths.clear();
      Object.assign(state.cfg, {
        buyMode: "buy1", automaticPricingEnabled, orderPriceSource: "highest",
        automaticPriceStrategy: "aggressive", minimumPriceFallback: true,
      });
      const data = { eCurrency: kind === "currency" ? 1 : 23, amtMaxBuyOrder: 45, cBuyOrders: 10, rgCompactBuyOrders: [45, kind === "truncated" ? 9 : 10] };
      if (kind === "contradictory-zero") { data.cBuyOrders = 0; data.amtMaxBuyOrder = 0; }
      if (kind === "invalid-zero") { data.cBuyOrders = false; data.amtMaxBuyOrder = 0; data.rgCompactBuyOrders = []; }
      const text = makeOrderbookHtml(data, kind === "item" ? "123-Other Card" : MARKET_HASH_NAME);
      const ui = makeUi();
      let requests = 0;
      ui.queue.fetch = async () => {
        requests++;
        return { status: 200, text };
      };
      const result = await buildBuyOrderPlan(selected, new Map(), ui);
      assert.equal(requests, 1);
      assert.equal(result.plan.length, 0, `${automaticPricingEnabled}/${kind}`);
      assert.equal(result.skipped.minimumPriceFallback, 0);
      assert.ok(result.firstPricingError);
    }
  }
});

test("modern SSR explicit zero buy orders retain the configured minimum-price fallback", async () => {
  for (const automaticPricingEnabled of [false, true]) {
    Object.assign(state.cfg, {
      buyMode: "buy1", automaticPricingEnabled, orderPriceSource: "highest", minimumPriceFallback: true,
    });
    const text = makeOrderbookHtml({ eCurrency: 23, cBuyOrders: 0, amtMaxBuyOrder: 0, rgCompactBuyOrders: [] });
    const ui = makeUi();
    ui.queue.fetch = async () => ({ status: 200, text });
    const result = await buildBuyOrderPlan(selected, new Map(), ui);
    assert.equal(result.plan.length, 1);
    assert.equal(result.plan[0].minimumFallbackReason, "no-buy-orders");
    assert.equal(result.skipped.minimumPriceFallback, 1);
  }
});

test("active orders show each scanned unit quote and discard stale prices on a partial rescan", async t => {
  const { querySelectedOrderPrices } = await import("../../src/features/active-orders.js");
  const { formatMoney } = await import("../../src/utils/format.js");
  Object.assign(state.cfg, { automaticPricingEnabled: true, automaticPriceStrategy: "balanced" });
  const groups = [85, 83, 84].map((frozenMinor, index) => ({
    key: String(index),
    appid: "730",
    marketHashName: `Item ${index}`,
    frozenMinor,
    remainingQuantity: 2,
    _smartCell: { isConnected: true },
  }));
  state.activeBuyOrderGroups = groups;
  state.selectedActiveBuyOrderGroups = new Set(groups.map(group => group.key));
  const calls = [];
  let includeDepth = true;
  let listingCurrency = 23;
  unsafeWindow.g_sessionID = "fixture";
  t.after(() => { delete unsafeWindow.g_sessionID; });
  window.fetch = async url => {
    if (new URL(url).searchParams.get("q") === "QueryUserBillingInfo") return billingResponse();
    calls.push(String(url));
    if (new URL(url).pathname.includes("/priceoverview/")) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, lowest_price: "¥0.62" }) };
    }
    const marketHashName = decodeURIComponent(new URL(url).pathname.split("/").pop());
    const orderbook = {
      amtMaxBuyOrder: 43, amtMinSellOrder: 55, eCurrency: listingCurrency, cBuyOrders: 4,
      ...(includeDepth ? { rgCompactBuyOrders: [43, 4] } : {}),
    };
    const queries = [753, 730].map(appid => ({
      queryKey: ["market", "orderbook", appid, marketHashName],
      state: { data: appid === 730 ? orderbook : {
        amtMaxBuyOrder: 70, amtMinSellOrder: 90, eCurrency: 23, cBuyOrders: 1, rgCompactBuyOrders: [70, 1],
      } },
    }));
    const renderContext = { queryData: JSON.stringify({ queries }) };
    return { ok: true, status: 200, text: async () =>
      `<script type="application/json" id="valve-ssr-data">${JSON.stringify({ renderContext })}</script>` };
  };

  try {
    await querySelectedOrderPrices();
    assert.equal(calls.length, 3);
    assert.ok(calls.every(url => url.includes("/listings/730/")));
    assert.deepEqual(groups.map(group => group.lowestSellMinor), [55, 55, 55]);
    assert.deepEqual(groups.map(group => group.suggestedMinor), [42, 42, 42]);
    assert.deepEqual(groups.map(group => group.quoteCurrencyId), [23, 23, 23]);
    assert.deepEqual(groups.map(group => group._smartCell.className), [
      "stch-active-order-smart saving", "stch-active-order-smart increase", "stch-active-order-smart",
    ]);
    assert.deepEqual(groups.map(group => group._smartCell.textContent),
      ["↓ ", "↑ ", ""].map(prefix => prefix + formatMoney(42, 23)));

    includeDepth = false;
    state.selectedActiveBuyOrderGroups = new Set(["0"]);
    await querySelectedOrderPrices();
    assert.equal(calls.length, 4);
    assert.equal(groups[0].lowestSellMinor, 55);
    assert.equal(groups[0].suggestedMinor, null);
    assert.equal(groups[0].quoteCurrencyId, null);
    assert.equal(groups[0]._smartCell.textContent, "无可用买价");
    assert.equal(groups[1].suggestedMinor, 42);

    includeDepth = true;
    listingCurrency = 1;
    state.selectedActiveBuyOrderGroups = new Set(["1"]);
    await querySelectedOrderPrices();
    assert.equal(calls.length, 6);
    assert.equal(groups[1].lowestSellMinor, 62);
    assert.equal(groups[1].suggestedMinor, null);
    assert.equal(groups[1].quoteCurrencyId, null);
  } finally {
    state.activeBuyOrderGroups = [];
    state.selectedActiveBuyOrderGroups.clear();
    state.activeOrderLowestPrices.clear();
  }
});
