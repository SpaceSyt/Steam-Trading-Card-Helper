import assert from "node:assert/strict";
import test from "node:test";

import { RequestQueue } from "../../src/request/queue.js";
import { setActiveCurrencyContext } from "../../src/services/currency.js";

globalThis.window = { g_steamID: "76561198000000000", g_strLanguage: "schinese" };
globalThis.location = new URL("https://steamcommunity.com/my/inventory/");
globalThis.document = {
  getElementById: () => null,
  querySelector: () => null,
  createElement: () => ({
    set innerHTML(text) { this.textContent = this.value = text; },
  }),
};
globalThis.GM_getValue = (_key, fallback) => fallback;
globalThis.GM_setValue = () => {};

const { state } = await import("../../src/state.js");
const { getSurplusResultKey, getVisibleSurplusResults, startSurplusScan, updateSurplusSummary } = await import("../../src/features/surplus.js");
const { loadGrindInventoryItems } = await import("../../src/features/grind.js");
const { loadCommunityInventoryCards } = await import("../../src/services/inventory.js");

function card(itemType, name, value = "") {
  return {
    appid: 753, classid: String(itemType), instanceid: "0", marketable: 1, tradable: 1,
    name, market_hash_name: `730-${name}`, market_fee_app: 730,
    market_bucket_id: `B730-${itemType}`, descriptions: [{ value }],
    tags: [
      { category: "item_class", internal_name: "item_class_2" },
      { category: "cardborder", internal_name: "cardborder_0" },
    ],
  };
}

test("card summary describes the remaining copies and current selection", t => {
  const summary = {};
  const row = { style: {} };
  t.mock.method(document, "getElementById", id =>
    id === "stch-surplus-summary" ? summary : id === "stch-surplus-summary-row" ? row : null);
  const previous = state.cfg;
  state.cfg = { ...previous, surplusKeepMaxLevelCards: true };
  const item = { appid: 730, marketHashName: "730-SWAT", surplusCount: 12, marketableCount: 12 };
  const processed = { appid: 730, marketHashName: "730-FBI", surplusCount: 0, marketableCount: 0, processedQuantity: 3 };
  const key = getSurplusResultKey(item);
  t.after(() => { state.cfg = previous; state.selectedSurplusResults.delete(key); });
  function text(items) {
    updateSurplusSummary(items);
    return summary.innerHTML.replace(/<\/?b>/g, "");
  }
  assert.equal(text([item]), "共 1 个徽章 · 1 种卡牌 · 多余 12 张可出售");
  state.selectedSurplusResults.add(key);
  item.marketableCount = 11;
  assert.equal(text([item, processed]), "共 1 个徽章 · 2 种卡牌 · 多余 12 张 · 1 张不可出售 · 已选 1 项");
  item.marketableCount = 0;
  assert.match(text([item]), /多余 12 张不可出售/);
  assert.equal(text([processed]), "共 1 个徽章 · 1 种卡牌 · 已处理 3 张");
  state.cfg.surplusKeepMaxLevelCards = false;
  assert.match(text([item]), /个卡牌组 · 1 种卡牌 · 12 张不可出售/);
});

test("zero instance IDs match across inventory pages without merging other variants", async () => {
  const queue = { async fetch(rawUrl) {
    const second = new URL(rawUrl).searchParams.has("start_assetid");
    return { data: {
      success: 1, more_items: !second, last_assetid: "1",
      descriptions: [card(1, "Balkan"), { ...card(1, "FBI"), instanceid: "3" }],
      assets: second ? [
        { classid: "1", assetid: "2", amount: "1" },
        { classid: "1", instanceid: 3, assetid: "3", amount: "1" },
      ] : [{ classid: "1", instanceid: 0, assetid: "1", amount: "1" }],
    } };
  } };
  const { groups } = await loadCommunityInventoryCards("123", queue);
  assert.deepEqual([...groups[0].cardsByHash.values()].map(item => [item.name, item.totalCount]),
    [["Balkan", 2], ["FBI", 1]]);
});

test("event processing shares inventory and filters before card and decoration lookups", async t => {
  const previous = state.cfg;
  state.cfg = { ...previous, surplusItemMode: "event", grindReserveCopies: 1 };
  t.after(() => { state.cfg = previous; });
  const descriptions = [
    { ...card(1, "Snow Dragon"), market_fee_app: 5612210, market_hash_name: "5612210-Snow Dragon" },
    card(2, "Snow Dragon"),
    ...[5612210, 730].map(appid => ({
      classid: String(appid), marketable: 1, market_hash_name: `${appid}-Blue Blizzard`,
      tags: [{ category: "Game", internal_name: `app_${appid}` }, { category: "item_class", internal_name: "item_class_3" }],
      owner_actions: [{ link: `GetGooValue(1, 2, ${appid}, 29, 0)` }],
    })),
  ];
  const assets = descriptions.map(({ classid, instanceid }) => ({ classid, instanceid, assetid: classid, amount: "2" }));
  const requests = [];
  const queue = { async fetch(url) {
    requests.push(new URL(url));
    return { data: { success: 1, descriptions, assets, goo_value: 40 } };
  } };
  const snapshot = {};
  const { groups } = await loadCommunityInventoryCards("123", queue, snapshot);
  const { items } = await loadGrindInventoryItems("123", queue, snapshot);
  assert.deepEqual(groups.map(group => group.appid), ["5612210"]);
  assert.deepEqual(items.map(item => [item.appid, item.quantity]), [["5612210", 1]]);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].pathname, "/inventory/123/753/6");
  assert.equal(requests[1].searchParams.get("appid"), "5612210");
});

test("decoration scanning queries only types with surplus across all inventory pages", async t => {
  const previous = state.cfg;
  state.cfg = { ...previous, surplusItemMode: "background", grindReserveCopies: 1 };
  t.after(() => { state.cfg = previous; });
  const lookups = [];
  const queue = { async fetch(rawUrl) {
    const url = new URL(rawUrl);
    if (url.pathname.startsWith("/inventory/")) {
      const second = url.searchParams.has("start_assetid");
      const types = second ? ["2"] : ["1", "2"];
      return { data: { success: 1, more_items: !second, last_assetid: "2",
        assets: types.map(type => ({ classid: type, assetid: second ? "3" : type, amount: "1" })),
        descriptions: types.map(type => ({
          classid: type, market_fee_app: 730, marketable: 1, market_hash_name: `730-Background ${type}`,
          tags: [{ category: "item_class", internal_name: "item_class_3" }],
          actions: [{ link: `GetGooValue(1, 2, 730, ${type}, 0)` }],
        })),
      } };
    }
    lookups.push(url.searchParams.get("item_type"));
    return { data: { success: 1, goo_value: 40 } };
  } };
  const { items, skipped } = await loadGrindInventoryItems("76561198000000000", queue);
  assert.deepEqual(lookups, ["2"]);
  assert.deepEqual(items.map(item => [item.marketHashName, item.quantity, item.totalGems]),
    [["730-Background 2", 1, 40]]);
  assert.equal(skipped.reserved, 2);
});

test("badge levels reserve inventory copies without guessing market hashes from badge titles", async t => {
  const previous = state.cfg;
  state.cfg = { ...previous, surplusItemMode: "card", surplusKeepMaxLevelCards: true };
  window.g_strProfileURL = "https://steamcommunity.com/id/fixture";
  t.after(() => { state.cfg = previous; delete window.g_strProfileURL; delete globalThis.DOMParser; });
  const cards = [
    { ...card(10, "先锋"), market_hash_name: "730-Vanguard (Trading Card)" },
    card(11, "Balkan"),
    card(12, "FBI"),
  ];
  globalThis.DOMParser = class {
    parseFromString() {
      return {
        querySelector: key => key === 'meta[name="Description"]' ? { content: "Game Badge (Level 3)" }
          : key === ".badge_card_set_card .badge_card_set_title" ? { textContent: "Vanguard" } : null,
        querySelectorAll: key => key === ".badge_card_set_card"
          ? ["Vanguard", "Balkan", "FBI"].map(textContent => ({
            querySelector: selector => selector === ".badge_card_set_title" ? { textContent } : null,
          })) : [],
      };
    }
  };
  t.mock.method(RequestQueue.prototype, "fetch", async rawUrl => {
    const url = new URL(rawUrl);
    if (url.pathname.startsWith("/inventory/")) return { data: {
      success: 1, descriptions: cards, assets: cards.map(({ classid, instanceid }, index) => ({
        classid, instanceid, assetid: classid, amount: String(4 - index),
      })),
    } };
    if (url.pathname.includes("/gamecards/730/")) return { text: "badge_card_set_card" };
    return { data: { success: 1, goo_value: 20, lowest_price: "¥0.29" }, text: "" };
  });
  await startSurplusScan();
  assert.deepEqual(state.surplusResults.map(item => [
    item.marketHashName, item.inventoryCount, item.reservedCount, item.surplusCount,
  ]).sort(), [["730-Balkan", 3, 2, 1], ["730-Vanguard (Trading Card)", 4, 2, 2]]);
});

test("a failed gem lookup does not hide marketable backgrounds or reduce the reserve", async t => {
  const previous = state.cfg;
  state.cfg = { ...previous, surplusItemMode: "background", grindReserveCopies: 1 };
  t.after(() => { state.cfg = previous; });
  const queue = { async fetch(url) {
    if (!url.includes("/inventory/")) throw new Error("unavailable");
    return { data: { success: 1,
      assets: ["1", "2"].map(assetid => ({ assetid, classid: "20", amount: "1" })),
      descriptions: [{
        classid: "20", market_fee_app: 730, marketable: 1, market_hash_name: "730-Blue",
        tags: [{ category: "item_class", internal_name: "item_class_3" }],
        owner_actions: [{ link: "GetGooValue(1, 2, 730, 20, 0)" }],
      }],
    } };
  } };
  const { items } = await loadGrindInventoryItems("123", queue);
  assert.deepEqual(items.map(item => [item.inventoryCount, item.reservedCount, item.marketableCount, item.gemValue]),
    [[2, 1, 1, 0]]);
});

test("surplus scan compares per-card gem proceeds and leaves unavailable yields unknown", async t => {
  const cards = [card(2, "Anarchist"), card(3, "Balkan"), card(4, "FBI", "可分解为 40 宝石")];
  cards[2].tags[1].internal_name = "cardborder_1";
  const lookups = [];
  const unexpected = [];
  t.mock.method(RequestQueue.prototype, "fetch", async rawUrl => {
    const url = new URL(rawUrl);
    if (url.pathname.startsWith("/inventory/")) {
      return { data: { success: 1, descriptions: cards, assets: cards.map(({ classid, instanceid }) => ({
        classid, instanceid, amount: "2", assetid: classid,
      })) } };
    }
    if (url.pathname === "/auction/ajaxgetgoovalueforitemtype/") {
      const params = Object.fromEntries(url.searchParams);
      lookups.push(params);
      if (params.item_type === "3") throw new Error("unavailable");
      return { data: { success: 1, goo_value: "40" } };
    }
    if (url.pathname.startsWith("/market/listings/")) return { text: "" };
    if (url.pathname === "/market/priceoverview/" && url.searchParams.get("currency") === "23") {
      const sack = url.searchParams.get("market_hash_name") === "753-Sack of Gems";
      return { data: { success: true, lowest_price: sack ? "¥4.54" : "¥0.29" } };
    }
    unexpected.push(rawUrl);
    throw new Error("Unexpected request");
  });
  const previous = state.cfg;
  state.cfg = { ...previous, surplusKeepMaxLevelCards: false, surplusIncludeFoil: false, surplusOnlyRecommended: false };
  t.after(() => { state.cfg = previous; });
  setActiveCurrencyContext({ wallet_currency: 23, wallet_market_minimum: 7, wallet_fee_minimum: 7 });

  await startSurplusScan();

  assert.deepEqual(unexpected, []);
  assert.deepEqual(lookups.sort((a, b) => a.item_type.localeCompare(b.item_type)), [
    { appid: "730", item_type: "2", border_color: "0" },
    { appid: "730", item_type: "3", border_color: "0" },
  ]);
  const byName = new Map(state.surplusResults.map(row => [row.cardName, row]));
  assert.equal(byName.get("FBI").isFoil, true);
  assert.equal(getVisibleSurplusResults().length, 2);
  state.cfg.surplusIncludeFoil = true;
  assert.equal(getVisibleSurplusResults().length, 3);
  for (const name of ["Anarchist", "FBI"]) {
    const row = byName.get(name);
    assert.equal(row.marketNetCents, 15);
    assert.equal(row.gemValue, 40);
    assert.equal(row.totalGems, 80);
    assert.equal(row.unitGemValueNetCents, 15.84);
    assert.equal(row.recommendationLabel, "分解");
    assert.match(row.recommendationReason, /¥0\.1584/);
  }
  assert.equal(byName.get("Balkan").recommendationKey, "unknown");
  assert.equal(byName.get("Balkan").recommendationLabel, "缺宝石数");
});

test("inventory progress coalesces bursts, skips hidden tabs and cannot repaint after a stop", async t => {
  const { createProcessingRefresh } = await import("../../src/ui/processing-view.js");
  let visible = true;
  const frames = [];
  const original = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = fn => frames.push(fn);
  t.after(() => {
    if (original) globalThis.requestAnimationFrame = original;
    else delete globalThis.requestAnimationFrame;
  });
  t.mock.method(document, "getElementById", id => id === "stch-tab-surplus"
    ? { classList: { contains: name => name === "active" && visible } } : null);
  const queue = { stopped: false };
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let renders = 0;
  const refresh = createProcessingRefresh(queue, () => renders++);
  for (let i = 1; i <= 100; i++) refresh();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(renders, 1);
  now = 50;
  refresh();
  assert.equal(frames.length, 0);
  now = 150;
  refresh();
  visible = false;
  frames.shift()();
  now = 300;
  refresh();
  assert.equal(frames.length, 0);
  visible = true;
  refresh();
  queue.stopped = true;
  frames.shift()();
  assert.equal(renders, 1);
});
