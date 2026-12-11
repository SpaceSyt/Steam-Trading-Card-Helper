import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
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
const { updateActiveOrdersActionState } = await import("../../src/ui/action-state.js");
const { submitBuyOrdersForSelection } = await import("../../src/features/orders.js");
const { setActiveCurrencyContext, getCurrencyContextById } = await import("../../src/services/currency.js");
const fixture = JSON.parse(await readFile(new URL("../fixtures-public/market/buy-orders.json", import.meta.url)));
const snapshotWith = items => ({ data: { eResult: 1, cTotal: items.length, rgItems: items } });
const cleanSnapshot = snapshotWith(fixture.data.rgItems.slice(0, 3));
const orders = parseActiveBuyOrdersResponse(cleanSnapshot, { currencyContext: getCurrencyContextById(23) }).orders;

test("batch submission stops on an uncertain receipt and checks active orders without resubmitting", async t => {
  const cards = ["A", "B"].map(name => ({
    name, marketHashName: "100-" + name, owned: 0, priceSource: "lowest", lowestCents: 26,
  }));
  const status = element();
  nodes.set("stch-order-status", status);
  state.orderResults = [{ appid: "100", level: 0, gameName: "Fixture", cards }];
  state.selectedOrderResults = new Set(["100_0"]);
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
  const log = t.mock.method(console, "log", () => {});
  for (const scenario of ["unknown", "matched", "different-price", "different-quantity", "unreadable", "network", "invalid-json", "success"]) {
    log.mock.resetCalls();
    state.pendingOrderQuantities.clear();
    const posted = [];
    let reads = 0;
    window.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.pathname === "/market/buyorders") {
        assert.equal(init.method ?? "GET", "GET");
        reads++;
        const items = [];
        if (posted.length && scenario === "unreadable") return new Response("Sign in");
        if (posted.length && ["matched", "different-price", "different-quantity"].includes(scenario)) {
          items.push({ order: {
            buy_orderid: "12345", appid: 753, hash_name: "100-A", wallet_currency: 23,
            price: scenario === "different-price" ? 25 : 26,
            quantity: scenario === "different-quantity" ? "2" : "1", quantity_remaining: "1",
          } });
        }
        return new Response(buyOrdersPage(snapshotWith(items)));
      }
      assert.equal(url.pathname, "/market/createbuyorder/");
      assert.equal(init.method, "POST");
      posted.push(new URLSearchParams(init.body).get("market_hash_name"));
      if (scenario === "network") throw new TypeError("Network error");
      if (scenario === "invalid-json") return new Response("Service unavailable", { status: 502 });
      return Response.json(scenario === "success" ? { success: 1, buy_orderid: String(posted.length) }
        : { success: 2, message: "Please verify whether the order was created or filled." });
    };
    await submitBuyOrdersForSelection("order");
    assert.deepEqual(posted, scenario === "success" ? ["100-A", "100-B"] : ["100-A"], scenario);
    assert.equal(reads, scenario === "success" ? 1 : 2, scenario);
    assert.equal(state.orderSubmissionRunning, false);
    const messages = log.mock.calls.map(call => call.arguments[1]).join("\n");
    if (scenario === "success") assert.match(status.textContent, /已提交 2 笔/);
    else {
      assert.doesNotMatch(messages, /成功 [1-9]|✓/);
      if (scenario === "matched") assert.match(messages, /已查到同价新挂单/);
      else if (scenario === "unreadable") assert.match(messages, /未能读取买单/);
      else assert.match(messages, /未查到匹配挂单/);
    }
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
    group.suggestedMinor = group.appid === "753" ? 25 : 103;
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
    } else if (url.pathname === "/market/createbuyorder/") {
      created.push(Object.fromEntries(params));
      if (options.switchAfterCreate) window.g_steamID = "76561198000000002";
      data = options.createResponses?.[created.length - 1] || options.createResponse || { success: 1, buy_orderid: "50000" };
    } else throw new Error(`Unexpected mock URL: ${url}`);
    const status = url.pathname === "/market/createbuyorder/"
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
  assert.deepEqual(result.created.map(({ appid, currency, quantity, price_total }) => [appid, currency, quantity, price_total]), [
    ["753", "23", "2", "50"], ["440", "23", "3", "309"],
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
    ["Second_Item", "3", "309"],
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
  const failed = await runRelist({ createResponse: { success: 1 } });
  assert.deepEqual(failed.cancelled, ["10001", "10002"]);
  assert.equal(failed.created.length, 1);
  assert.match(failed.status, /原单已撤销，新单未确认/);
});

test("mobile confirmation polls only the same confirmation and never restarts an uncertain order", async () => {
  const wait = id => ({ need_confirmation: true, confirmation: { confirmation_id: id } });
  const result = await runRelist({ createResponses: [wait("54321"), wait("67890")] });
  assert.deepEqual(result.created.map(body => body.confirmation), ["0", "54321"]);
  assert.deepEqual(result.created.map(body => body.price_total), ["50", "50"]);
  assert.deepEqual(result.cancelled, ["10001", "10002"]);
  assert.match(result.status, /新单未确认/);
});

test("Steam's HTTP 406 confirmation challenge continues with the same order and confirmation ID", async () => {
  const result = await runRelist({
    unquotedApps: ["440"], createStatuses: [406, 200],
    createResponses: [{ need_confirmation: true, confirmation: { confirmation_id: "12345" } }],
  });
  assert.deepEqual(result.created.map(body => body.confirmation), ["0", "12345"]);
  assert.deepEqual(result.created.map(body => body.price_total), ["50", "50"]);
  assert.match(result.status, /重挂完成/);
});

test("switching accounts after cancellation or during mobile confirmation stops further writes", async () => {
  const afterCancel = await runRelist({ switchAfterStatus: true, unquotedApps: ["753"] });
  assert.deepEqual(afterCancel.cancelled, ["10003"]);
  assert.deepEqual(afterCancel.created, []);
  const challenge = { need_confirmation: true, confirmation: { confirmation_id: "54321" } };
  const afterCreate = await runRelist({ switchAfterCreate: true, createResponse: challenge });
  assert.deepEqual(afterCreate.created.map(body => body.confirmation), ["0"]);
  assert.match(afterCreate.status, /Steam 会话或币种已改变/);
});

test("a server error with a confirmation ID never polls or creates a second order", async () => {
  const result = await runRelist({
    createStatus: 503, createResponse: { need_confirmation: true, confirmation: { confirmation_id: "54321" } },
  });
  assert.deepEqual(result.created.map(body => body.confirmation), ["0"]);
  assert.deepEqual(result.cancelled, ["10001", "10002"]);
  assert.match(result.status, /新单未确认/);
});
