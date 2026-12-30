import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  aggregateActiveBuyOrders,
  isCancelBuyOrderResponseSuccessful,
  parseActiveBuyOrdersResponse,
} from "../../src/services/active-buy-orders.js";

const fixture = JSON.parse(await readFile(new URL("../fixtures-public/market/buy-orders.json", import.meta.url)));
const currencyContext = { currencyId: 23, verified: true };
const account = "76561198000000001";
globalThis.window = { g_steamID: account, g_rgWalletInfo: { wallet_currency: 23 } };
const { fetchActiveBuyOrderSnapshot } = await import("../../src/services/market-orders.js");
const { getCurrencyContextById, setActiveCurrencyContext } = await import("../../src/services/currency.js");
const { buyOrdersPage } = await import("../fixtures-public/market/buy-orders-fixture.js");
setActiveCurrencyContext(getCurrencyContextById(23));

test("reads exact order IDs, remaining quantities and bid prices in wallet minor units", () => {
  const snapshot = parseActiveBuyOrdersResponse(fixture, { currencyContext });
  assert.equal(snapshot.orders.length, 3);
  assert.equal(snapshot.diagnostics.length, 1);
  const groups = aggregateActiveBuyOrders(snapshot.orders);
  const group = groups.find(item => item.marketHashName === "100-Test Card");
  assert.equal(group.remainingQuantity, 3);
  assert.equal(group.frozenMinor, 79);
  assert.deepEqual(group.orders.map(o => o.orderId), ["10001", "10002"]);
  const sample = structuredClone(fixture.data.rgItems[0]);
  sample.order.buy_orderid = "18446744073709551610";
  const result = parseActiveBuyOrdersResponse({ data: { eResult: 1, cTotal: 1, rgItems: [sample] } }, { currencyContext });
  assert.equal(result.orders[0].orderId, sample.order.buy_orderid);
});

test("typical prices require matching order identity, currency and agreement across the group", () => {
  const items = structuredClone(fixture.data.rgItems.slice(0, 2));
  for (const item of items) Object.assign(item, { recent_price: "39", recent_price_currency: 23, market_low: 21 });
  const time = Date.now();
  const group = (rows, dataUpdatedAt = time) => aggregateActiveBuyOrders(parseActiveBuyOrdersResponse({
    dataUpdatedAt, data: { eResult: 1, cTotal: rows.length, rgItems: rows },
  }, { currencyContext }).orders)[0];
  assert.deepEqual(group(items).typical, { minor: 39, currencyId: 23, observedAt: time });
  assert.equal(group(items).frozenMinor, 79);
  assert.equal(group(items, time + 60000).typical, undefined);
  for (const patch of [
    { recent_price: null }, { recent_price: 0 }, { recent_price: 1.5 }, { recent_price: 40 },
    { recent_price_currency: 1 }, { description: undefined },
    { order: { ...items[1].order, market_bucket_id: "other" } },
  ]) {
    const changed = { ...items[1], ...patch };
    assert.equal(group([items[0], changed]).typical, undefined);
    assert.equal(group([changed, items[0]]).typical, undefined);
  }
});

test("ambiguous IDs, mismatched descriptions, currency, and invalid quantities are excluded", () => {
  for (const patch of [{ buy_orderid: 1e19 }, { wallet_currency: 1 }, { hash_name: "wrong" },
    { appid: 440 }, { price: 0 }, { price: 1.25 }, { quantity_remaining: "5" }, { quantity_remaining: ["1"] }]) {
    const item = structuredClone(fixture.data.rgItems[0]);
    Object.assign(item.order, patch);
    const result = parseActiveBuyOrdersResponse({ data: { eResult: 1, cTotal: 1, rgItems: [item] } }, { currencyContext });
    assert.equal(result.orders.length, 0);
    assert.equal(result.diagnostics.length, 1);
  }
});

function pageResponse(page, total = 51, pageSize = 50, count = Math.min(pageSize, total - page * pageSize)) {
  const rgItems = Array.from({ length: count }, (_, index) => {
    const item = structuredClone(fixture.data.rgItems[0]);
    item.order.buy_orderid = String(page * pageSize + index + 1);
    return item;
  });
  return { data: { eResult: 1, cTotal: total, rgItems } };
}

const countOnly = { queryKey: ["buyorders", { bCountOnly: true }, 0, 50], state: { status: "success", data: { eResult: 1, cTotal: 0 } } };
function detail(page, size, data) {
  return { queryKey: ["buyorders", { bCountOnly: false }, page, size], state: { status: "success", data } };
}

test("uses only successful detail queries for an authenticated empty list", async () => {
  const empty = detail(0, 100, pageResponse(0, 0).data);
  for (const queries of [[countOnly, empty], [empty, countOnly]]) {
    const snapshot = await fetchActiveBuyOrderSnapshot({ fetch: () => ({ text: buyOrdersPage({ queries }) }) });
    assert.deepEqual(snapshot, { account, orders: [], diagnostics: [] });
  }
});

test("loads each detail page exactly once, including full final pages", async () => {
  for (const [pageSize, total] of [[50, 0], [50, 50], [50, 51], [100, 100], [100, 101]]) {
    const pages = [];
    const snapshot = await fetchActiveBuyOrderSnapshot({ fetch: async url => {
      const page = Number(new URL(url).searchParams.get("p")) - 1;
      pages.push(page);
      const { data } = pageResponse(page, total, pageSize);
      const queries = [countOnly, detail(page, pageSize, data)];
      return { text: buyOrdersPage({ queries }) };
    } });
    assert.deepEqual(pages, total > pageSize ? [0, 1] : [0]);
    assert.equal(snapshot.orders.length, total);
    assert.equal(snapshot.diagnostics.length, 0);
  }
});

test("rejects ambiguous, failed or invalid detail queries even with a successful count", async () => {
  const { data } = pageResponse(0, 0);
  const empty = detail(0, 100, data);
  for (const queries of [
    [], [empty, detail(0, 50, data)],
    [detail(0, 100, pageResponse(0, 101, 100, 99).data)],
    [{ ...empty, state: { status: "error", data } }],
    ...[0, -1, 1.5, "100", null, Number.MAX_SAFE_INTEGER + 1].map(size => [detail(0, size, data)]),
    ...[undefined, 0, null, {}].map(rgItems => [detail(0, 100, { ...data, rgItems })]),
    [detail(0, 100, { ...data, eResult: 2 })],
  ]) {
    const text = buyOrdersPage({ queries: [countOnly, ...queries] });
    await assert.rejects(fetchActiveBuyOrderSnapshot({ fetch: () => ({ text }) }), /Steam 未返回现有订购单/);
  }
});

test("rejects login, wrong account, count-only, failed, short, or changing pages", async () => {
  const first = buyOrdersPage(pageResponse(0));
  for (const text of ["<html>Sign in</html>", buyOrdersPage(pageResponse(1), { page: 1, account: "76561198000000002" }),
    buyOrdersPage(pageResponse(1), { page: 1, pageSize: 100 }),
    buyOrdersPage({ queries: [countOnly] }),
    first, buyOrdersPage(pageResponse(0, 51, 50, 1), { page: 1 }),
    buyOrdersPage({ data: { eResult: 21, cTotal: 0, rgItems: [] } }, { page: 1 }),
    buyOrdersPage(pageResponse(1, 52, 50, 1), { page: 1 }), buyOrdersPage(pageResponse(1, 51, 50, 0), { page: 1 })]) {
    const responses = [first, text];
    await assert.rejects(fetchActiveBuyOrderSnapshot({ fetch: () => ({ text: responses.shift() }) }));
  }
});

test("requires an unambiguous successful cancellation response", () => {
  assert.equal(isCancelBuyOrderResponseSuccessful(true, {}), false);
  assert.equal(isCancelBuyOrderResponseSuccessful(true, { success: 1 }), true);
  assert.equal(isCancelBuyOrderResponseSuccessful(true, { success: true }), false);
  assert.equal(isCancelBuyOrderResponseSuccessful(true, { success: "1" }), false);
  assert.equal(isCancelBuyOrderResponseSuccessful(true, { success: 0 }), false);
  assert.equal(isCancelBuyOrderResponseSuccessful(false, { success: 1 }), false);
  assert.equal(isCancelBuyOrderResponseSuccessful(true, null), false);
});
