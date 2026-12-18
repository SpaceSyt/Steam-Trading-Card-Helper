import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { billingResponse, listingPage, readOrderMutation } from "../fixtures-public/market/native-buy-order.js";
import { buyOrdersPage } from "../fixtures-public/market/buy-orders-fixture.js";

globalThis.GM_getValue = () => null;
globalThis.GM_setValue = () => {};
const owner = "76561198000000001";
globalThis.window = { g_sessionID: "mock-session", g_steamID: owner };
const nodes = new Map();
let confirmAction;
let preview;
function element() {
  const children = [];
  return {
    children, style: {}, classList: { toggle() {} },
    append(...values) { children.push(...values); },
    appendChild(value) { children.push(value); },
    replaceChildren() { children.length = 0; },
    querySelector(selector) {
      if (selector === ".stch-order-list") return preview = element();
      if (selector === `[data-action="${confirmAction}"]`) {
        return { addEventListener(event, listener) { queueMicrotask(listener); } };
      }
      return element();
    },
    addEventListener() {}, remove() {},
  };
}
globalThis.document = {
  cookie: "", body: element(), getElementById: id => nodes.get(id), createElement: element,
};
const { state } = await import("../../src/state.js");
const { aggregateActiveBuyOrders, parseActiveBuyOrdersResponse } = await import("../../src/services/active-buy-orders.js");
const { cancelSelectedBuyOrders, hasCurrentActiveBuyOrders, refreshActiveBuyOrders, relistSelectedBuyOrders } = await import("../../src/features/active-orders.js");
const { submitBuyOrdersForSelection } = await import("../../src/features/orders.js");
const { updateActiveOrdersActionState } = await import("../../src/ui/action-state.js");
const { setActiveCurrencyContext, getCurrencyContextById } = await import("../../src/services/currency.js");
const fixture = JSON.parse(await readFile(new URL("../fixtures-public/market/buy-orders.json", import.meta.url)));
const snapshotWith = items => ({ data: { eResult: 1, cTotal: items.length, rgItems: items } });
const cleanSnapshot = snapshotWith(fixture.data.rgItems.slice(0, 3));
const orders = parseActiveBuyOrdersResponse(cleanSnapshot, { currencyContext: getCurrencyContextById(23) }).orders;

test("batch confirmation submits each selected card through Steam's item buy-order action", async t => {
  const cards = ["The Beastmaster", "The Gunner", "Tyreen Calypso"].map((name, index) => ({
    name, marketHashName: "397540-" + name, owned: 0, priceSource: "lowest", lowestCents: index === 0 ? 10 : 26 + index,
  }));
  const status = element();
  nodes.set("stch-order-status", status);
  state.orderResults = [{ appid: "397540", level: 0, gameName: "Borderlands 3", cards }];
  state.selectedOrderResults = new Set(["397540_0"]);
  Object.assign(state.cfg, { buyMode: "buy1", automaticPricingEnabled: false, orderPriceSource: "lowest", priceAdjustment: 0 });
  window.g_rgWalletInfo = { wallet_currency: 23, wallet_market_minimum: 3 };
  setActiveCurrencyContext(getCurrencyContextById(23));
  confirmAction = "confirm";
  t.after(() => {
    nodes.delete("stch-order-status");
    state.orderResults = [];
    state.selectedOrderResults.clear();
    state.pendingOrderQuantities.clear();
  });
  for (const scenario of ["accepted", "unconfirmed", "rejected"]) {
    state.pendingOrderQuantities.clear();
    const posted = [];
    let billingReads = 0;
    window.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.pathname === "/market/buyorders") return new Response(buyOrdersPage(snapshotWith([])));
      if (url.searchParams.get("q") === "QueryUserBillingInfo") {
        billingReads++;
        assert.equal(url.searchParams.get("qp"), "[]");
        return billingResponse({ wallet_info: { wallet_currency: 23, wallet_market_minimum: "7", wallet_currency_increment: "1" } });
      }
      if (url.pathname.startsWith("/market/listings/753/")) {
        const hash = decodeURIComponent(url.pathname.split("/").at(-1));
        return new Response(listingPage(753, hash));
      }
      assert.match(preview.children[0].children.at(-1).textContent, /0\.21$/);
      posted.push(readOrderMutation(input, init));
      if (posted.length === 1 && scenario === "unconfirmed") return Response.json({ data: { eResult: 2 } });
      if (posted.length === 1 && scenario === "rejected") return Response.json({ data: { eResult: 29 } });
      return Response.json({ data: { eResult: 1, buy_orderid: String(posted.length) } });
    };
    await submitBuyOrdersForSelection("order");
    assert.deepEqual(posted.map(({ market_hash_name, price_total, quantity }) => [market_hash_name, price_total, quantity]),
      cards.slice(0, scenario === "unconfirmed" ? 1 : cards.length).map(card => [card.marketHashName, Math.max(21, card.lowestCents), 1]));
    assert.ok(posted.every(order => order.appid === 753 && order.eCurrency === 23 && order.tradefee_tax === 0));
    assert.equal(billingReads, 1);
    assert.equal(state.orderSubmissionRunning, false);
    if (scenario === "unconfirmed") assert.match(status.textContent, /本批已停止/);
  }
});

test("direct cancellation uses only the current account's readable snapshot", async t => {
  globalThis.confirm = () => true;
  t.after(() => { delete globalThis.confirm; });
  for (const scenario of ["same-account", "failed-refresh", "different-account", "other-account-refresh", "other-account-tab", "switch-mid-batch", "session-mid-batch"]) {
    window.g_steamID = owner;
    window.g_sessionID = "mock-session";
    window.g_rgWalletInfo = { wallet_currency: 23 };
    setActiveCurrencyContext(getCurrencyContextById(23));
    const cancelled = [];
    let reads = 0;
    window.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.pathname === "/market/buyorders") {
        reads++;
        return new Response(scenario === "failed-refresh" && reads === 2 ? "<html>Sign in</html>"
          : buyOrdersPage(cleanSnapshot, { account: window.g_steamID }));
      }
      assert.equal(url.pathname, "/market/cancelbuyorder/");
      assert.equal(init.method, "POST");
      cancelled.push(new URLSearchParams(init.body).get("buy_orderid"));
      if (scenario === "switch-mid-batch") window.g_steamID = "76561198000000002";
      if (scenario === "session-mid-batch") window.g_sessionID = "different-session";
      return new Response('{"success":1}');
    };
    await refreshActiveBuyOrders();
    state.selectedActiveBuyOrderGroups = new Set(state.activeBuyOrderGroups.map(group => group.key));
    assert.equal(state.selectedActiveBuyOrderGroups.size, 2);
    if (scenario === "failed-refresh") await refreshActiveBuyOrders();
    if (scenario === "different-account") window.g_steamID = "76561198000000002";
    if (scenario.startsWith("other-account")) {
      window.g_steamID = "76561198000000002";
      if (scenario === "other-account-refresh") await refreshActiveBuyOrders();
      else assert.equal(hasCurrentActiveBuyOrders(), false);
      assert.equal(state.selectedActiveBuyOrderGroups.size, 0);
    }
    await cancelSelectedBuyOrders();
    const expected = scenario === "same-account" ? ["10001", "10002", "10003"]
      : scenario.endsWith("mid-batch") ? ["10001"] : [];
    assert.deepEqual(cancelled, expected, scenario);
    assert.equal(reads, ["failed-refresh", "other-account-refresh"].includes(scenario) ? 2 : 1, scenario);
    const expectedOwner = scenario === "same-account" ? owner : scenario === "other-account-refresh" ? window.g_steamID : "";
    assert.equal(state.activeOrdersAccount, expectedOwner, scenario);
    assert.equal(state.activeBuyOrderGroups.length, scenario === "other-account-refresh" ? 2 : 0);
    assert.equal(state.selectedActiveBuyOrderGroups.size, 0);
    assert.equal(state.activeOrdersCancelling, false);
  }
});

async function runRelist(options = {}) {
  window.g_steamID = owner;
  window.g_sessionID = "mock-session";
  setActiveCurrencyContext(getCurrencyContextById(23));
  window.g_rgWalletInfo = { wallet_currency: 23 };
  preview = null;
  confirmAction = options.confirm === false ? "cancel" : "confirm";
  const status = element();
  nodes.set("stch-active-orders-status", status);
  nodes.set("stch-active-orders-log", element());
  state.activeBuyOrderGroups = aggregateActiveBuyOrders(orders);
  state.selectedActiveBuyOrderGroups = new Set(state.activeBuyOrderGroups.map(group => group.key));
  for (const group of state.activeBuyOrderGroups) {
    if (options.unquotedApps?.includes(group.appid)) {
      group.suggestedMinor = null;
      group.quoteCurrencyId = null;
      continue;
    }
    group.suggestedMinor = options.unitPrice ?? (group.appid === "753" ? 25 : 103);
    group.quoteCurrencyId = options.currencyId ?? 23;
  }
  const relist = element();
  nodes.set("stch-active-orders-relist", relist);
  updateActiveOrdersActionState();
  const buttonDisabled = relist.disabled;
  const cancelled = [];
  const created = [];
  let snapshots = 0;
  window.fetch = async (input, init) => {
    const url = new URL(input);
    const params = new URLSearchParams(init?.body);
    let data;
    if (url.pathname === "/market/buyorders") {
      assert.equal(url.searchParams.get("p"), "1");
      snapshots++;
      if (options.walletAfterConfirmation) window.g_rgWalletInfo.wallet_currency = options.walletAfterConfirmation;
      data = snapshots > 1 ? snapshotWith([]) : options.snapshot || cleanSnapshot;
      return new Response(buyOrdersPage(data, { account: window.g_steamID }));
    } else if (url.pathname === "/market/cancelbuyorder/") {
      cancelled.push(params.get("buy_orderid"));
      data = options.cancelResponse || { success: 1 };
    } else if (url.pathname === "/market/getbuyorderstatus/") {
      const id = url.searchParams.get("buy_orderid");
      if (options.switchAfterStatus) window.g_steamID = "76561198000000002";
      data = options.statusResponse || { success: 1, active: 0, quantity_remaining: id === "10003" ? "3" : 1 };
    } else if (url.pathname.startsWith("/market/listings/")) {
      const [, , , app, hash] = url.pathname.split("/");
      return new Response(listingPage(Number(app), decodeURIComponent(hash), { owner: window.g_steamID, ...options.listing }));
    } else if (url.searchParams.get("q") === "QueryUserBillingInfo") {
      return billingResponse(options.billing);
    } else if (url.pathname === "/market/actions") {
      created.push(readOrderMutation(input, init));
      if (options.switchAfterCreate) window.g_steamID = "76561198000000002";
      data = { data: options.createResponses?.[created.length - 1] || options.createResponse || { eResult: 1, buy_orderid: "50000" } };
    } else throw new Error(`Unexpected mock URL: ${url}`);
    const status = url.pathname === "/market/actions"
      ? options.createStatuses?.[created.length - 1] ?? options.createStatus ?? 200
      : 200;
    return new Response(JSON.stringify(data), { status });
  };
  await relistSelectedBuyOrders();
  return { cancelled, created, snapshots, buttonDisabled, status: status.textContent || "", log: nodes.get("stch-active-orders-log").children };
}

test("confirmed relist reuses the displayed unit price and combines only the verified unfilled units", async () => {
  const result = await runRelist();
  assert.deepEqual(result.cancelled, ["10001", "10002", "10003"]);
  assert.deepEqual(result.created.map(({ appid, eCurrency, quantity, price_total }) => [appid, eCurrency, quantity, price_total]), [
    [753, 23, 2, 50], [440, 23, 3, 309],
  ]);
  assert.match(preview.children[0].children[2].textContent, /0\.25/);
  assert.match(result.status, /重挂完成/);
});

test("declining confirmation, changed orders and mismatched currency never cancel orders", async () => {
  for (const options of [
    { confirm: false }, { snapshot: snapshotWith([]) }, { currencyId: 1 }, { walletAfterConfirmation: 1 },
    { snapshot: fixture },
    { snapshot: snapshotWith([...cleanSnapshot.data.rgItems, cleanSnapshot.data.rgItems[0]]) },
    { snapshot: snapshotWith([...cleanSnapshot.data.rgItems, { order: { ...fixture.data.rgItems[0].order, buy_orderid: "99999", quantity_remaining: "bad" } }]) },
  ]) {
    const result = await runRelist(options);
    assert.deepEqual(result.cancelled, []);
    assert.deepEqual(result.created, []);
  }
});

test("relisting verifies the billing requirements and item identity before cancelling the original order", async () => {
  for (const options of [
    { listing: { owner: "76561198000000002" } },
    { listing: { buckets: ["Other item"] } },
    { billing: { require_billing_info: true } },
    { billing: { wallet_info: { wallet_currency: 1 } } },
    { billing: { country_code: "US" } },
    { billing: { tax_rate: { tradefee_addtax: true, tradefee_taxrate: 10 } } },
    { billing: { success: false, eResult: 21 } },
    { unitPrice: 20, billing: { wallet_info: { wallet_currency: 23, wallet_market_minimum: "7", wallet_currency_increment: "1" } } },
  ]) {
    const result = await runRelist(options);
    assert.deepEqual(result.cancelled, []);
    assert.deepEqual(result.created, []);
  }
});

test("a malformed order from a different app does not prevent a verified group from relisting", async () => {
  const unrelated = { order: { ...fixture.data.rgItems[0].order, buy_orderid: "99999", appid: 440, quantity_remaining: "bad" } };
  const result = await runRelist({ unquotedApps: ["440"], snapshot: snapshotWith([...cleanSnapshot.data.rgItems, unrelated]) });
  assert.deepEqual(result.cancelled, ["10001", "10002"]);
  assert.equal(result.created.length, 1);
});

test("selecting all with mixed quotes previews and relists only quoted orders", async () => {
  const result = await runRelist({ unquotedApps: ["753"] });
  assert.equal(result.buttonDisabled, false);
  assert.deepEqual(preview.children.map(row => row.children[0].textContent), ["Second Item"]);
  assert.deepEqual(result.cancelled, ["10003"]);
  assert.deepEqual(result.created.map(({ market_hash_name, quantity, price_total }) => [market_hash_name, quantity, price_total]), [
    ["Second_Item", 3, 309],
  ]);
});

test("selecting all without any quotes disables relisting and leaves the original orders untouched", async () => {
  const result = await runRelist({ unquotedApps: ["753", "440"] });
  assert.equal(result.buttonDisabled, true);
  assert.equal(preview, null);
  assert.deepEqual(result.cancelled, []);
  assert.deepEqual(result.created, []);
});

test("unconfirmed cancellation or status stops before the next order without creating a replacement", async () => {
  for (const options of [
    { cancelResponse: { success: 0 } },
    { statusResponse: { success: 1, active: 1, quantity_remaining: 2 } },
    { statusResponse: { success: 1, active: 0 } },
    { statusResponse: { success: 1, active: 0, quantity_remaining: 3 } },
  ]) {
    const result = await runRelist(options);
    assert.deepEqual(result.cancelled, ["10001"]);
    assert.deepEqual(result.created, []);
    assert.match(result.status, /重挂停止/);
  }
});

test("a fully filled order is never recreated and an ambiguous create response stops the batch", async () => {
  const filled = await runRelist({ statusResponse: { success: 1, active: false, quantity_remaining: 0 } });
  assert.deepEqual(filled.created, []);
  const failed = await runRelist({ createResponse: { eResult: 1 } });
  assert.deepEqual(failed.cancelled, ["10001", "10002"]);
  assert.equal(failed.created.length, 1);
  assert.match(failed.status, /原单已撤销，新单未确认/);
});

test("mobile confirmation polls only the same confirmation and never restarts an uncertain order", async () => {
  const wait = id => ({ eResult: 22, confirmation_id: id });
  const result = await runRelist({ createResponses: [wait("54321"), wait("67890")] });
  assert.deepEqual(result.created.map(body => body.confirmation_id), [undefined, "54321"]);
  assert.deepEqual(result.created.map(body => body.price_total), [50, 50]);
  assert.deepEqual(result.cancelled, ["10001", "10002"]);
  assert.match(result.status, /新单未确认/);
});

test("Steam's eResult 22 confirmation challenge continues with the same order and confirmation ID", async () => {
  const result = await runRelist({
    unquotedApps: ["440"], createStatuses: [200, 200],
    createResponses: [{ eResult: 22, confirmation_id: "12345" }],
  });
  assert.deepEqual(result.created.map(body => body.confirmation_id), [undefined, "12345"]);
  assert.deepEqual(result.created.map(body => body.price_total), [50, 50]);
  assert.match(result.status, /重挂完成/);
});

test("switching accounts after cancellation or during mobile confirmation stops further writes", async () => {
  const afterCancel = await runRelist({ switchAfterStatus: true, unquotedApps: ["753"] });
  assert.deepEqual(afterCancel.cancelled, ["10003"]);
  assert.deepEqual(afterCancel.created, []);
  const challenge = { eResult: 22, confirmation_id: "54321" };
  const afterCreate = await runRelist({ switchAfterCreate: true, createResponse: challenge });
  assert.deepEqual(afterCreate.created.map(body => body.confirmation_id), [undefined]);
  assert.match(afterCreate.status, /Steam 会话或币种已改变/);
});

test("a server error with a confirmation ID never polls or creates a second order", async () => {
  const result = await runRelist({
    createStatus: 503, createResponse: { eResult: 22, confirmation_id: "54321" },
  });
  assert.deepEqual(result.created.map(body => body.confirmation_id), [undefined]);
  assert.deepEqual(result.cancelled, ["10001", "10002"]);
  assert.match(result.status, /新单未确认/);
});
