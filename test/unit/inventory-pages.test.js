import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = globalThis;
const { readInventoryPages } = await import("../../src/services/inventory-pages.js");
const { recordProcessedAsset, summarizeProcessingItem } = await import("../../src/services/processed-assets.js");
const { selectSurplusAssets } = await import("../../src/parsers/inventory.js");

async function collect(pages) {
  const result = [];
  for await (const page of pages) result.push(page);
  return result;
}

function inventoryQueue() {
  const urls = [];
  return {
    urls,
    async fetch(url) {
      urls.push(url);
      const second = new URL(url).searchParams.has("start_assetid");
      return { data: {
        success: 1,
        assets: [{ assetid: second ? "2" : "1" }],
        descriptions: [],
        more_items: !second,
        last_assetid: "1",
        total_inventory_count: 2,
      } };
    },
  };
}

test("one batch shares complete inventory pages without a second pagination request", async () => {
  const queue = inventoryQueue();
  const snapshot = {};
  const first = await collect(readInventoryPages("123", queue, { snapshot }));
  const second = await collect(readInventoryPages("123", queue, { snapshot }));
  assert.equal(queue.urls.length, 2);
  assert.equal(new URL(queue.urls[1]).searchParams.get("start_assetid"), "1");
  assert.deepEqual(second, first);
  assert.equal(second[0], first[0]);
  assert.equal(snapshot.complete, true);
});

test("partial inventories and another account never reuse a complete snapshot", async () => {
  const queue = inventoryQueue();
  const snapshot = {};
  let stopped = false;
  for await (const _page of readInventoryPages("123", queue, { snapshot, shouldStop: () => stopped })) {
    stopped = true;
  }
  assert.equal(snapshot.complete, false);
  assert.equal(queue.urls.length, 1);
  await collect(readInventoryPages("123", queue, { snapshot }));
  assert.equal(queue.urls.length, 3);
  await collect(readInventoryPages("456", queue, { snapshot }));
  assert.equal(queue.urls.length, 5);
  assert.match(queue.urls[3], /inventory\/456\//);
});

test("failed inventory responses cannot become reusable snapshots", async () => {
  const snapshot = {};
  await assert.rejects(collect(readInventoryPages("123", {
    fetch: async () => ({ data: { success: 0, error: "inventory unavailable" } }),
  }, { snapshot })), /inventory unavailable/);
  assert.equal(snapshot.complete, false);
});

test("submitted stack quantities follow only the same owner's asset until Steam removes them", async () => {
  const steamId = "owner";
  const base = { category: "card", surplusCount: 4, inventoryCount: 10, marketableCount: 4 };
  const original = { assetid: "17", contextid: "6", amount: 10, selectedAmount: 4, marketable: true, tradable: true };
  recordProcessedAsset(steamId, { ...base }, original, 4);
  async function inventory(amount, owner = steamId, appid = "753") {
    const data = { success: 1, assets: amount ? [
      { assetid: "17", amount }, { assetid: "18", amount: 2 },
    ] : [] };
    const [page] = await collect(readInventoryPages(owner, { fetch: async () => ({ data }) }, { appid }));
    return page.assets;
  }
  const pending = await inventory(10);
  assert.equal(pending[0].pendingQuantity, 4);
  assert.equal(pending[1].pendingQuantity, undefined);
  const row = summarizeProcessingItem({ ...base, surplusCount: 6, inventoryCount: 12, assets: selectSurplusAssets(pending, 2) });
  assert.equal(row.processedQuantity, 4);
  assert.equal(row.surplusCount, 2);
  assert.equal(row.assets[0].selectedAmount, 2);
  assert.equal((await inventory(10, "other"))[0].pendingQuantity, undefined);
  assert.equal((await inventory(10, steamId, "730"))[0].pendingQuantity, undefined);
  assert.equal((await inventory(8))[0].pendingQuantity, 2);
  assert.equal((await inventory(6))[0].pendingQuantity, undefined);
  assert.equal((await inventory(11))[0].pendingQuantity, undefined);

  recordProcessedAsset(steamId, { ...base }, { ...original, amount: 10, selectedAmount: 4, pendingQuantity: 0 }, 4);
  await inventory(0);
  assert.equal((await inventory(10))[0].pendingQuantity, undefined);
});

test("failed pagination cannot clear a submitted quantity on an earlier page", async () => {
  const owner = "partial";
  recordProcessedAsset(owner, { quantity: 1, inventoryCount: 2 },
    { assetid: "7", originalAmount: 2, amount: 1 }, 1);
  let page = 0;
  await assert.rejects(collect(readInventoryPages(owner, { async fetch() {
    if (page++) throw new Error("offline");
    return { data: { success: 1, assets: [{ assetid: "7", amount: "1" }], more_items: 1, last_assetid: "7" } };
  } })), /offline/);
  const data = { success: 1, assets: [{ assetid: "7", amount: "2" }] };
  const [retry] = await collect(readInventoryPages(owner, { fetch: async () => ({ data }) }));
  assert.equal(retry.assets[0].pendingQuantity, 1);
});

test("overlapping pages do not offer the same asset twice", async () => {
  const snapshot = {};
  let page = 0;
  const queue = { async fetch() {
    return { data: { success: 1, assets: [{ assetid: "7", amount: "1" }], more_items: !page++, last_assetid: "7" } };
  } };
  await assert.rejects(collect(readInventoryPages("overlap", queue, { snapshot })), /库存分页/);
  assert.equal(snapshot.complete, false);
});

test("missing or repeating cursors stop without reusing partial inventories", async () => {
  for (const cursor of ["", "9"]) {
    const snapshot = {};
    let calls = 0;
    const queue = { async fetch() {
      assert.ok(++calls <= 2);
      return { data: { success: 1, assets: [{ assetid: String(calls) }], more_items: 1, last_assetid: cursor } };
    } };
    await assert.rejects(collect(readInventoryPages("123", queue, { snapshot })), /库存分页/);
    assert.equal(snapshot.complete, false);
  }
});
